import {choose, clean, quantity} from './core.mjs';
const SOURCE='https://datos.produccion.gob.ar/dataset/sepa-precios';
const unitMap={kg:'kg',kgr:'kg',kilogramo:'kg',kilogramos:'kg',g:'g',gr:'g',grs:'g',gramo:'g',gramos:'g',l:'l',lt:'l',litro:'l',litros:'l',ml:'ml',cc:'ml',mililitro:'ml',mililitros:'ml',u:'u',un:'u',unidad:'u',unidades:'u',uni:'u',m:'m',metro:'m',metros:'m',hoja:'hojas',hojas:'hojas'};
export function sepaProduct(row,item,store){
 if(!row.name||!Number.isFinite(row.price)||row.price<=0)return null;
 const name=String(row.name),u=unitMap[clean(row.unit).trim().replace(/\.$/,'')],a=Number(row.amount);
 let size=quantity(name,item.unit), skuName=name;
 // Use the structured net package content only when the description does not provide it.
 // Do not interpret a single retail package as a single egg/tea bag/sheet.
 if(!size&&Number.isFinite(a)&&a>0){
  let suffix=null;
  if(item.unit==='g'&&['kg','g'].includes(u))suffix=u;
  if(item.unit==='ml'&&['l','ml'].includes(u))suffix=u;
  if(item.unit==='u'&&u==='u'&&(a>1||item.singleUnit))suffix='un';
  if(item.unit==='m'&&u==='m')suffix='m';
  if(item.unit==='hojas'&&u==='hojas')suffix='hojas';
  if(suffix)skuName=name+' '+a+' '+suffix;
 }
 return {productName:name,brand:row.brand||'',link:store.url,availabilityVerified:false,items:[{nameComplete:skuName,measurementUnit:'un',unitMultiplier:1,sellers:[{commertialOffer:{Price:row.price,AvailableQuantity:1}}]}]};
}
export function selectSepaBranch(branches,catalog,store,checkedAt){
 const time=Date.parse(checkedAt);if(!Number.isFinite(time)||Date.now()-time>=36*3600000||time>Date.now())throw Error('SEPA: fecha no vigente');
 const matches=[];
 for(const branch of branches||[]){
  if(!branch.id||!branch.label||!Array.isArray(branch.products))continue;
  const records=[],diagnostics={};
  for(const item of catalog){
   const include=new RegExp(item.include),exclude=item.exclude&&new RegExp(item.exclude);
   const products=branch.products.filter(p=>include.test(clean(p.name))&&(!exclude||!exclude.test(clean(p.name)))).map(p=>sepaProduct(p,item,store)).filter(Boolean);
   const r=choose(products,item,{...store,localVerified:true},checkedAt);
   diagnostics[item.id]={at:checkedAt,status:r?'matched':'no_compatible_product',candidates:products.length,query:item.query,source:'SEPA',branch:branch.label};
   if(r){r.url=SOURCE;r.comparison.url=SOURCE;r.source='SEPA – Precios Claros (Secretaría de Comercio)';r.branchId=branch.id;r.branch=branch.label;r.availabilityVerified=false;records.push(r);}
  }
  matches.push({records,diagnostics,branch:branch.label,branchId:branch.id});
 }
 // One real branch per chain; never combine the cheapest products from different branches.
 return matches.sort((a,b)=>b.records.length-a.records.length||a.branchId.localeCompare(b.branchId))[0]||null;
}
