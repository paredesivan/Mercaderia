import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {stores,choose} from '../src/core.mjs';
import {getProducts} from '../src/extended-sources.mjs';
import {selectSepaBranch} from '../src/sepa.mjs';
const catalog=JSON.parse(await fs.readFile('data/catalogo.json','utf8'));
const data=JSON.parse(await fs.readFile('data/precios.json','utf8'));
const requested=process.env.ONLY_STORES?.split(',').map(s=>s.trim()==='libertad'?'anonima':s.trim());
const queue=stores.filter(s=>!requested||requested.includes(s.id));
const diagnostics=structuredClone(data.diagnostics||{}),checks={...data.checks};
// Never relabel old Libertad records as La Anónima.
delete diagnostics.libertad;delete checks.libertad;
delete diagnostics.microgo;delete checks.microgo;
data.records=data.records.filter(r=>!['libertad','microgo'].includes(r.storeId));
const output=new Map();let successes=0,failures=0;
const now=()=>new Date().toISOString(),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wanted=queue.filter(s=>['anonima','dar','carrefour','coto','jumbo','gallega','reina','gringa','santiago'].includes(s.id)).map(s=>s.id);
const sepaPromise=(async()=>{
 if(!wanted.length)return {data:null,error:null};
 try{
  const {stdout,stderr}=await promisify(execFile)('python3',['scripts/sepa.py',...wanted],{maxBuffer:192*1024*1024,timeout:12*60*1000});
  if(stderr)console.log(stderr.trim());
  const result=JSON.parse(stdout);
  if(!result.stores||!result.checkedAt)throw Error('Respuesta SEPA inválida');
  return {data:result,error:null};
 }catch(e){const error=String(e.stderr||e.message||e).trim().slice(0,600);console.warn('SEPA:',error);return {data:null,error};}
})();
async function updateStore(store){
 const records=new Map(data.records.filter(r=>r.storeId===store.id).map(r=>[r.itemId,r]));
 diagnostics[store.id]={};
 let sepaReason='',sepaBest=null;
 if(wanted.includes(store.id)){
  const sepa=await sepaPromise;
  try{
   if(!sepa.data)throw Error(sepa.error||'SEPA no disponible');
   const best=selectSepaBranch(sepa.data.stores[store.id],catalog,store,sepa.data.checkedAt);
   if(!best?.records.length){
    const detail=sepa.data.diagnostics?.[store.id];
    const reason=detail?(!detail.banners.length?'sin bandera ni razón social identificada en el archivo':!detail.branches?'cadena identificada, sin sucursales físicas de Rosario':!detail.products?'sucursales encontradas, sin precios de lista válidos':'precios encontrados, sin coincidencias compatibles con la canasta'):'sin productos compatibles';
    throw Error(`SEPA: ${reason}${detail?` (${detail.banners.length} banderas, ${detail.branches} sucursales, ${detail.products} productos)` : ''}`);
   }
   if(store.type!=='sepa'&&store.id!=='dar'){sepaBest=best;}else{
   // Preserve a newer existing snapshot only when all its records belong to the same SEPA branch.
   const old=[...records.values()];
   const newer=old.length>0&&old.every(r=>r.source?.startsWith('SEPA')&&r.branchId===best.branchId&&Date.parse(r.checkedAt)>Date.parse(sepa.data.checkedAt));
   const selected=newer?old:best.records;
   output.set(store.id,selected);diagnostics[store.id]=best.diagnostics;
   checks[store.id]={at:now(),message:`SEPA – Precios Claros (Secretaría de Comercio), sucursal: ${best.branch}. ${selected.length}/${catalog.length} artículos compatibles. Precio de lista del día informado; stock a confirmar. Enlaces a la fuente de datos, no a la ficha individual.`};
   successes+=catalog.length;console.log(store.name,selected.length+'/'+catalog.length,'SEPA',best.branch);return;}
  }catch(e){sepaReason=String(e.message||e).slice(0,600);console.warn(store.name,sepaReason);}
 }
 if(store.type==='sepa'){
  for(const item of catalog)diagnostics[store.id][item.id]={at:now(),status:'error',error:sepaReason,query:item.query};
  checks[store.id]={at:now(),message:'Sin actualización: '+sepaReason+'. Se conservan los registros anteriores con su fecha original.'};
  output.set(store.id,[...records.values()]);failures+=catalog.length;return;
 }
 let completed=0,found=0,attempted=0,skipped=0,errors=[],fatalStreak=0,halt='';
 const onlineMatches=new Map();
 for(const item of catalog){
  if(halt){diagnostics[store.id][item.id]={at:now(),status:'skipped',error:halt,query:item.query};skipped++;continue;}
  attempted++;
  try{
   let products;
   for(let attempt=0;attempt<2;attempt++){
    try{products=await getProducts(store,item);break;}catch(error){if(attempt||/HTTP\s+(401|403|429)\b/.test(String(error.message)))throw error;await sleep(1500);}
   }
   if(!Array.isArray(products))throw Error('Formato de catálogo no reconocido');
   const record=choose(products,item,store,now());
   if(record){onlineMatches.set(item.id,record);found++;}
   diagnostics[store.id][item.id]={at:now(),status:record?'matched':'no_compatible_product',candidates:products.length,query:item.query,rejected:record?[]:products.slice(0,5).map(p=>p.productName)};
   completed++;successes++;fatalStreak=0;
  }catch(error){
   const message=String(error.message||error);diagnostics[store.id][item.id]={at:now(),status:'error',error:message,query:item.query};errors.push(message);failures++;
   // Circuit breaker only for explicit access/rate limits or repeated transport outages.
   // A 400 or a parser mismatch on one query does not stop the remaining categories.
   if(/HTTP\s+(401|403|429)\b/.test(message))halt='Fuente bloqueada o limitada: '+message;
   else if(/timeout|timed out|fetch failed|network|aborted/i.test(message)){if(++fatalStreak>=3)halt='Fuente inaccesible tras tres fallos de red: '+message;}
   else fatalStreak=0;
  }
  if(attempted%10===0)console.log(store.name,attempted+'/'+catalog.length+' categorías intentadas');
  if(!halt)await sleep(250);
 }
 if(sepaBest&&sepaBest.records.length>=onlineMatches.size&&sepaBest.records.length>0){
  output.set(store.id,sepaBest.records);diagnostics[store.id]=sepaBest.diagnostics;
  checks[store.id]={at:now(),message:`SEPA: ${sepaBest.branch}. ${sepaBest.records.length}/${catalog.length} artículos. Catálogo online: ${onlineMatches.size} coincidencias. Se eligió una única sucursal rosarina; stock a confirmar.`};return;
 }
 // Do not mix a SEPA branch and an unspecified online catalog in one shopping plan.
 const previousSepa=[...records.values()].some(r=>r.source?.startsWith('SEPA'));
 if(onlineMatches.size&&previousSepa){
  records.clear();for(const [id,r] of onlineMatches)records.set(id,r);
 }else for(const [id,r] of onlineMatches)records.set(id,r);
 const message=`${attempted}/${catalog.length} categorías intentadas; ${completed} respuestas válidas; ${found} productos compatibles; ${errors.length} errores; ${skipped} omitidas.${sepaReason?' SEPA: '+sepaReason+'.':''}${errors.length?' '+[...new Set(errors)].join('; ')+'. Registros anteriores conservados con su fecha original cuando corresponde.':''}${store.localVerified?' Tienda de Rosario identificada.':' Sucursal y entrega online en Rosario sin confirmar; ver origen de los precios.'}`;
 checks[store.id]={at:now(),message};output.set(store.id,[...records.values()]);console.log(store.name,message);
}
async function worker(){while(queue.length)await updateStore(queue.shift());}
await Promise.all([worker(),worker(),worker(),worker()]);
data.records=[...data.records.filter(r=>!output.has(r.storeId)),...[...output.values()].flat()];data.checks=checks;data.diagnostics=diagnostics;data.at=now();data.normalizationVersion=2;
await fs.writeFile('data/precios.json.tmp',JSON.stringify(data,null,2)+'\n');await fs.rename('data/precios.json.tmp','data/precios.json');
console.log('Actualización terminada:',data.records.length,'registros,',successes,'consultas exitosas,',failures,'fallidas');
if(!successes)console.warn('Ninguna fuente respondió: se conservaron los datos anteriores.');
