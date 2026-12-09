#!/usr/bin/env python3
"""Read the official SEPA daily archive, only for requested Rosario chains.
Stdlib only. Emits JSON to stdout, diagnostics to stderr. No credentials.
"""
import csv, datetime as dt, io, json, math, os, re, shutil, sys, tempfile, unicodedata, urllib.request, zipfile
from collections import defaultdict
from pathlib import PurePosixPath
API = 'https://datos.produccion.gob.ar/api/3/action/package_show?id=sepa-precios'
SOURCE = 'https://datos.produccion.gob.ar/dataset/sepa-precios'
ART = dt.timezone(dt.timedelta(hours=-3))

def norm(v):
    return ''.join(c for c in unicodedata.normalize('NFKD', str(v or '').lower()) if not unicodedata.combining(c))

def val(row, *keys):
    return next((str(row[k]).strip() for k in keys if row.get(k)), '')

def chain(row):
    banner = norm(val(row, 'comercio_bandera_nombre', 'bandera_nombre'))
    legal = norm(val(row, 'comercio_razon_social', 'comercio_razonsocial'))
    for cid, pattern in [('carrefour',r'\bcarrefour\b'),('coto',r'\bcoto\b'),('jumbo',r'\bjumbo\b'),('gallega',r'\bla\s+gallega\b'),('reina',r'\bla\s+reina\b'),('gringa',r'\bla\s+gringa\b'),('santiago',r'\bsuper\s+santiago\b')]:
        if re.search(pattern,banner) or (not banner and re.search(pattern,legal)): return cid
    if re.search(r'\bla\s*anonima\b', banner) or re.search(r'\bimportadora y exportadora de la patagonia\b', legal): return 'anonima'
    if re.search(r'\b(?:micro\s*go|micro\s*pack)\b', banner): return 'microgo'
    if re.search(r'\bdar\b', banner): return 'dar'
    if re.search(r'\bdavid\s+rosental\b', legal) and (not banner or re.search(r'rosental|supermercado|^sin bandera$', banner)): return 'dar'
    if not banner and re.search(r'\bmicropack\b', legal): return 'microgo'
    return None

def key(row):
    return tuple(val(row,k) for k in ('id_comercio','id_bandera','id_sucursal'))

def rows(z, name):
    with z.open(name) as f, io.TextIOWrapper(f, encoding='utf-8-sig', errors='replace', newline='') as stream:
        yield from csv.DictReader(stream, delimiter='|')

def parse_date(s):
    m = re.search(r'(20\d{2})[-_](\d{2})[-_](\d{2})', str(s or ''))
    if m:
        try: return dt.date(*map(int,m.groups()))
        except ValueError: pass
    return None

def date_from_resource(r):
    # Publication date in resource name/description preferred to modification timestamp.
    for k in ('name','description','last_modified'):
        d = parse_date(r.get(k))
        if d: return d
    return None

def request(url):
    if not url.startswith('https://'): raise ValueError('SEPA: URL no HTTPS')
    return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent':'CanastaRosario/1.1 (public price data)'}), timeout=90)

def download(target):
    with request(API) as resp: meta=json.load(resp)
    resources = []
    for r in meta['result']['resources']:
        url = r.get('url','')
        if str(r.get('format','')).lower()!='zip' and not url.lower().endswith('.zip'): continue
        day = date_from_resource(r)
        if day: resources.append((day, url))
    if not resources: raise ValueError('SEPA: sin ZIP diario con fecha comprobable')
    day,url = max(resources)
    today=dt.datetime.now(ART).date()
    if not 0 <= (today-day).days <= 1: raise ValueError(f'SEPA: archivo no vigente ({day})')
    with request(url) as resp, open(target,'wb') as f: shutil.copyfileobj(resp,f)
    return day

def positive(v):
    try:
        x=float(v.replace(',','.'))
        return x if math.isfinite(x) and x>0 else None
    except (ValueError,AttributeError): return None

def scan(z, day, wanted, out, stats, depth=0):
    if depth>3: raise ValueError('SEPA: exceso de ZIP anidados')
    groups=defaultdict(dict)
    for name in z.namelist():
        p=PurePosixPath(name); base=p.name.lower()
        if base in ('comercio.csv','sucursales.csv','productos.csv'):
            groups[str(p.parent)][base]=name
        elif base.endswith('.zip'):
            with tempfile.TemporaryFile() as f:
                with z.open(name) as src: shutil.copyfileobj(src,f)
                f.seek(0)
                with zipfile.ZipFile(f) as nested: scan(nested,day,wanted,out,stats,depth+1)
    for folder, files in groups.items():
        if set(files)!={'comercio.csv','sucursales.csv','productos.csv'}: continue
        archive_day=parse_date(folder)
        if archive_day and archive_day!=day: continue
        banners={}
        for r in rows(z,files['comercio.csv']):
            c=chain(r); k=key(r)[:2]
            if c in wanted and all(k):
                banners[k]=c
                stats[c]['banners'].add((k, val(r,'comercio_bandera_nombre','bandera_nombre'), val(r,'comercio_razon_social','comercio_razonsocial')))
        if not banners: continue
        branches={}
        for r in rows(z,files['sucursales.csv']):
            k=key(r); c=banners.get(k[:2]); loc=norm(val(r,'sucursales_localidad')); prov=norm(val(r,'sucursales_provincia'))
            if not c or not all(k): continue
            stats[c]['locations'].add((loc,prov))
            if loc.strip() != 'rosario' or prov.strip() not in ('ar-s','santa fe','s'): continue
            kind=norm(val(r,'sucursales_tipo'))
            if 'web' in kind or 'mayorista' in kind or 'distribu' in kind: continue
            bid='|'.join(k); address=val(r,'sucursales_direccion'); name=val(r,'sucursales_nombre')
            b=out[c].setdefault(bid,{'id':bid,'label':', '.join(v for v in (name,address,'Rosario') if v),'products':[]})
            branches[k]=b
        if not branches: continue
        for r in rows(z,files['productos.csv']):
            b=branches.get(key(r))
            if not b: continue
            price=positive(val(r,'productos_precio_lista')); name=val(r,'productos_descripcion')
            if not price or not name: continue
            b['products'].append({'name':name,'brand':val(r,'productos_marca'),'amount':positive(val(r,'productos_cantidad_presentacion')),'unit':val(r,'productos_unidad_medida_presentacion'),'price':price})

def main():
    wanted=set(sys.argv[1:]) or {'anonima','dar','carrefour','coto','jumbo','gallega','reina','gringa','santiago'}
    if not wanted <= {'anonima','dar','carrefour','coto','jumbo','gallega','reina','gringa','santiago'}: raise ValueError('Cadena SEPA desconocida')
    with tempfile.TemporaryDirectory() as directory:
        path=os.path.join(directory,'sepa.zip')
        # Optional fixture only: explicitly specify the file date, still enforce freshness in JS.
        if os.environ.get('SEPA_LOCAL_ZIP'):
            path=os.environ['SEPA_LOCAL_ZIP']; day=dt.date.fromisoformat(os.environ['SEPA_LOCAL_DATE'])
        else: day=download(path)
        out={c:{} for c in wanted}
        stats={c:{'banners':set(),'locations':set()} for c in wanted}
        with zipfile.ZipFile(path) as z: scan(z,day,wanted,out,stats)
    summary={c:{'banners':sorted(v['banners']),'locations':sorted(v['locations']),'branches':len(out[c]),'products':sum(len(b['products']) for b in out[c].values())} for c,v in stats.items()}
    print('SEPA diagnóstico: '+json.dumps(summary,ensure_ascii=False),file=sys.stderr)
    checked=dt.datetime.combine(day,dt.time(0),ART).isoformat()
    print(json.dumps({'source':SOURCE,'checkedAt':checked,'stores':{c:list(b.values()) for c,b in out.items()},'diagnostics':summary},ensure_ascii=False))

if __name__=='__main__':
    try: main()
    except Exception as e: print(f'SEPA: {e}',file=sys.stderr); sys.exit(1)
