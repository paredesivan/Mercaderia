import {getProducts as original} from './sources.mjs';
import {choose,clean} from './core.mjs';
import {parseUnico,decodeHTML} from './html-sources.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const alternates={
 '2':['leche entera','leche'], '3':['huevos','huevo','maple'], '4':['queso cremoso','cremoso'], '6':['crema de leche','crema'], '9':['arroz largo fino','arroz'], '11':['harina 000','harina'], '13':['sal fina','sal'], '14':['aceite girasol','girasol','aceite'], '17':['te negro','te'], '18':['cacao polvo','cacao'], '19':['pure tomate','tomate'], '24':['pan lactal','lactal'], '25':['galletitas agua','galletitas'], '26':['galletitas dulces','galletitas'], '29':['vinagre alcohol','vinagre'], '31':['gaseosa cola','coca cola','pepsi'], '32':['agua mineral sin gas','agua mineral'], '34':['jugo en polvo','jugo polvo','jugo'], '37':['tomate redondo','tomate'], '39':['manzana roja','manzana'], '41':['pollo entero','pollo'], '42':['carne picada','picada'], '43':['papel higienico','higienico'], '44':['rollo cocina','rollo de cocina','cocina'], '47':['jabon liquido ropa','jabon liquido','jabon'], '48':['jabon tocador','jabon'], '49':['crema dental','pasta dental','dental'], '50':['shampoo','champu']
};
function queries(item){return [...new Set([...(item.queries||[]),item.query,...(alternates[item.id]||[]),...(item.query.includes(' ')?[item.query.split(' ')[0]]:[])])].slice(0,4);}
async function fetchPublic(url,accept='text/html,application/json;q=0.9'){
 const r=await fetch(url,{signal:AbortSignal.timeout(10000),headers:{Accept:accept,'User-Agent':'CanastaRosario/2.0 (public catalog price comparison)'}});
 if(!r.ok)throw Error('HTTP '+r.status);
 return r;
}
function officialURL(value,store){try{const u=new URL(value,store.url);if(u.protocol==='https:'&&u.hostname===new URL(store.url).hostname)return u.href;}catch{}return null;}
function product(name,price,link,{brand='',weighted=false}={}){
 if(!name||!link||!Number.isFinite(price)||price<=0)return null;
 return {productName:name,brand,link,availabilityVerified:false,items:[{nameComplete:name,measurementUnit:weighted?'kg':'un',unitMultiplier:1,sellers:[{commertialOffer:{Price:price,AvailableQuantity:1}}]}]};
}
export function wooProduct(row,store){
 if(row.is_in_stock!==true||row.type!=='simple'||row.is_purchasable!==true)return null;
 const p=row.prices||{};
 if(p.currency_code!=='ARS'||!Number.isInteger(p.currency_minor_unit)||p.currency_minor_unit<0||p.currency_minor_unit>3)return null;
 const price=Number(p.price)/10**p.currency_minor_unit;
 const name=decodeHTML(row.name||'');
 // Store API has no reliable per-kilo metadata; exclude unquantified items in choose.
 // Do not infer weight from a product being sold in a meat/produce category.
 if(/\b(?:kg|kilo)\b/i.test(name)&&! /\d\s*kg\b/i.test(name))return null;
 return product(name,price,officialURL(row.permalink,store));
}
// WooCommerce HTML fallback. Only cards with a named product link, price and cart control.
// Discard price ranges, conditional promotions and unavailable products.
export function parseWooHTML(html,store){
 const results=[];
 const headings=[...html.matchAll(/<h[23]\b[^>]*>[\s\S]*?<\/h[23]>/gi)];
 for(let i=0;i<headings.length;i++){
  const h=headings[i], previousEnd=i?headings[i-1].index+headings[i-1][0].length:0;
  const next=i+1<headings.length?headings[i+1].index:html.length;
  const name=decodeHTML(h[0]);
  const after=html.slice(h.index+h[0].length,Math.min(next,h.index+h[0].length+3500));
  // Resolve only a link to the product adjacent to the title (inside it, or its immediate enclosing anchor).
  const inside=h[0].match(/href=["']([^"']+)["']/i)?.[1];
  const before=html.slice(Math.max(previousEnd,h.index-700),h.index);
  const wrapping=before.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*$/i)?.[1];
  const link=officialURL(inside||wrapping||'',store);
  if(!link||! /\/(?:producto|product)\//i.test(new URL(link).pathname))continue;
  if(/agotado|sin stock|out.of.stock|seleccionar opciones|select options/i.test(decodeHTML(after)))continue;
  if(!/add_to_cart|add-to-cart|agregar al carrito|anadir al carrito|añadir al carrito/i.test(after))continue;
  const visible=decodeHTML(after.replace(/<del\b[^>]*>[\s\S]*?<\/del>/gi,''));
  const prices=[...visible.matchAll(/\$\s*([\d.]+,\d{2})(?!\d)/g)];
  if(!prices.length||new Set(prices.map(m=>m[1])).size!==1||/llevando|segunda unidad|\b[23]\s*x\s*[12]\b|precio por mayor/i.test(visible))continue;
  const price=Number(prices[0][1].replace(/\./g,'').replace(',','.'));
  const weighted=/\$\s*[\d.]+,\d{2}\s*\/\s*kg\b/i.test(visible);
  // Some themes render a unit-price beside the retail price: ambiguous cards are omitted.
  const p=product(name,price,link,{weighted});if(p)results.push(p);
 }
 if(!results.length&&!/no (?:se )?(?:encontraron|hay) (?:productos|resultados)|no products were found/i.test(decodeHTML(html)))throw Error('Woo: listado público sin precios interpretables');
 return results;
}
async function woo(store,query){
 // Standard public WooCommerce Store API. If not exposed, use the public search page.
 let firstError;
 try{
  const list=[];
  for(let page=1;page<=3;page++){
   const u=new URL('/wp-json/wc/store/v1/products',store.url);u.searchParams.set('search',query);u.searchParams.set('per_page','100');u.searchParams.set('page',String(page));
   const r=await fetchPublic(u,'application/json');const rows=await r.json();if(!Array.isArray(rows))throw Error('Woo: JSON no reconocido');
   list.push(...rows.map(x=>wooProduct(x,store)).filter(Boolean));
   if(rows.length<100||Number(r.headers.get('x-wp-totalpages'))===page)break;await delay(150);
  }
  return list;
 }catch(e){firstError=e.message;}
 try{
  const list=[];
  for(let page=1;page<=3;page++){
   const u=new URL(page===1?'/':`/page/${page}/`,store.url);u.searchParams.set('s',query);u.searchParams.set('post_type','product');
   const r=await fetchPublic(u);const html=await r.text();const parsed=parseWooHTML(html,store);list.push(...parsed);
   if(!parsed.length||! /rel=["']next["']|class=["'][^"']*next[^"']*page-numbers/i.test(html))break;await delay(150);
  }
  return list;
 }catch(e){throw Error(`Woo API: ${firstError}; HTML: ${e.message}`);}
}
const categories={
 '1':'manteca','2':'leches','3':'huevos','4':'quesos y fiambres','5':'yogures','6':'cremas de leche','7':'dulce de leche','8':'quesos rallados','9':'arroces','10':'pastas secas','11':'harinas','12':'azucares','13':'sal y condimentos','14':'aceites','15':'yerbas','16':'cafes','17':'infusiones','18':'cacaos','19':'salsas y pures','20':'legumbres','21':'enlatados','22':'enlatados','23':'polenta','24':'lactales','25':'galletitas','26':'galletitas','27':'mermeladas','28':'aderezos','29':'vinagres','30':'rebozadores','31':'gaseosas','32':'aguas','33':'aguas','34':'polvos para preparar','35':'verduras','36':'verduras','37':'verduras','38':'frutas','39':'frutas','40':'verduras','41':'pollos','42':'cortes vacunos','43':'papeles','44':'papeles','45':'higiene del hogar','46':'lavandinas','47':'cuidado de ropa','48':'higiene','49':'dentrific','50':'ducha y cabello'
};
const menus=new Map(),categoryCache=new Map();
// Public category pages observed on both official stores; use them only if search finds no compatible result.
// Category URLs are cached so one page is never downloaded repeatedly for every item.
const wooGroups={
 gringa:{lacteos:'lacteos',quesos:'quesos',almacen:'almacen',bebidas:'bebidas',limpieza:'limpieza',perfumeria:'perfumeria',carniceria:'carniceria',verduleria:'verduleria',galletitas:'galletitas',pastas:'pastas',panificacion:'panificacion'},
 santiago:{lacteos:'lacteos',quesos:'fiambreria',almacen:'comestibles',bebidas:'bebidas',limpieza:'limpieza',perfumeria:'perfumeria',carniceria:'carnes',verduleria:'comestibles',galletitas:'galletitas',pastas:'arroz-fideos',panificacion:'panificacion',aceites:'aceites',infusiones:'infusiones',enlatados:'enlatados',condimentos:'especias-condimentos'}
};
function wooGroup(item,store){
 const id=Number(item.id);
 if([1,2,5,6,7].includes(id))return 'lacteos';if([4,8].includes(id))return 'quesos';
 if([9,10,11,23].includes(id))return store.id==='santiago'?'pastas':'almacen';
 if([13,29].includes(id)&&store.id==='santiago')return 'condimentos';if(id===14&&store.id==='santiago')return 'aceites';
 if([15,16,17].includes(id)&&store.id==='santiago')return 'infusiones';if([21,22].includes(id)&&store.id==='santiago')return 'enlatados';
 if([25,26].includes(id))return 'galletitas';if([24,30].includes(id))return 'panificacion';if(id>=31&&id<=34)return 'bebidas';if(id>=35&&id<=40)return 'verduleria';if(id===41||id===42)return 'carniceria';if(id>=43&&id<=47)return 'limpieza';if(id>=48)return 'perfumeria';return 'almacen';
}
async function wooCategory(store,item){
 const slug=wooGroups[store.id]?.[wooGroup(item,store)];if(!slug)return [];
 const root=new URL((store.id==='gringa'?'/categoria-producto/':'/product-category/')+slug+'/',store.url).href;
 if(!categoryCache.has(root))categoryCache.set(root,(async()=>{
  const list=[];
  // Limit fallback crawling; incomplete category pages are never presented as the whole catalog.
  for(let i=1;i<=8;i++){
   try{const html=await (await fetchPublic(i===1?root:root+'page/'+i+'/')).text();const page=parseWooHTML(html,store);list.push(...page);if(!page.length||! /rel=["']next["']|class=["'][^"']*next[^"']*page-numbers/i.test(html))break;await delay(150);}catch(e){if(!list.length)throw e;break;}
  }return list;
 })());return categoryCache.get(root);
}

export function categoryLinks(html,store){
 const m=new Map();
 for(const a of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)){
  const link=officialURL(a[1],store),label=clean(decodeHTML(a[2])).trim();
  if(link&&label&&/\/lista\//.test(new URL(link).pathname))m.set(link,label);
 }
 return m;
}
async function unicoCategory(store,item){
 if(!menus.has(store.id))menus.set(store.id,fetchPublic(store.url).then(r=>r.text()).then(h=>categoryLinks(h,store)));
 const links=await menus.get(store.id), term=categories[item.id];if(!term)return [];
 const selected=[...links].filter(([_,name])=>name.includes(term)).slice(0,2);
 if(!selected.length)return [];
 const all=[];
 for(const [url] of selected){
  if(!categoryCache.has(url))categoryCache.set(url,(async()=>{
   const list=[];let page=url;const seen=new Set();
   for(let i=0;i<5&&page&&!seen.has(page);i++){
    seen.add(page);const r=await fetchPublic(page),html=await r.text();list.push(...parseUnico(html,store));
    const base=new URL(url).pathname.replace(/\/\d+\/?$/,'/');
    const next=[...categoryLinks(html,store).keys()].find(x=>new URL(x).pathname===base+(i+2));
    page=next||null;if(page)await delay(100);
   }
   return list;
  })());
  all.push(...await categoryCache.get(url));
 }
 return all;
}
export async function getProducts(store,item){
 let products=[],errors=[],successes=0;
 for(const q of queries(item)){
  try{
   const found=store.type==='woo'?await woo(store,q):await original(store,{...item,query:q,queries:[q]});
   products.push(...found);successes++;
   if(choose(products,item,store,new Date().toISOString()))break;
  }catch(e){errors.push(e.message);if(/HTTP\s+(401|403|429)\b|fetch failed|timeout|aborted/i.test(e.message))break;}
  await delay(100);
 }
 if(store.type==='woo'&&!choose(products,item,store,new Date().toISOString())){
  try{const fromCategory=await wooCategory(store,item);if(fromCategory.length){products.push(...fromCategory);successes++;}}catch(e){errors.push(e.message);}
 }
 if(store.type==='unico'&&!choose(products,item,store,new Date().toISOString())){
  try{const fromCategory=await unicoCategory(store,item);if(fromCategory.length){products.push(...fromCategory);successes++;}}catch(e){errors.push(e.message);}
 }
 if(!successes)throw Error(errors.join('; ').slice(0,500)||'No hubo respuesta válida');
 // Deduplicate identical products without losing differently priced packs.
 return [...new Map(products.map(p=>[JSON.stringify([p.link,p.productName,p.items]),p])).values()];
}
