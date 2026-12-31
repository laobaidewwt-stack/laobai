// The only stored traffic state is a clock/deadline; no credentials or records.
export const IDLE_MS=10*60*1000;
export class TrafficGate {
  constructor({now=Date.now,storage=null,hidden=()=>false,online=()=>true}={}) {this.now=now;this.storage=storage;this.hidden=hidden;this.online=online;this.lastActivity=now();this.until=0;this.kind='';this.failures=0;this.key='laobai_traffic_pause_v2';}
  activity(){this.lastActivity=this.now();}
  get persistent(){try{const p=JSON.parse(this.storage?.getItem(this.key)||'null');return p&&Number.isFinite(p.until)&&p.until>this.now()&&p.until<=this.now()+24*3600000&&['quota_exceeded','rate_limited'].includes(p.kind)?p:null;}catch{return null;}}
  blocked(){const p=this.persistent;return p|| (this.until>this.now()?{until:this.until,kind:this.kind}:null);}
  canPoll(){return !this.hidden()&&this.online()&&this.now()-this.lastActivity<IDLE_MS&&!this.blocked();}
  delay(base=30000){const p=this.blocked();return p?Math.max(base,Math.min(3600000,p.until-this.now()+1000)):base;}
  throttle(kind,ms,persist=false){const deadline=this.now()+ms;this.until=Math.max(this.until,deadline);this.kind=kind;if(persist)try{const old=this.persistent;if(!old||old.until<deadline)this.storage?.setItem(this.key,JSON.stringify({until:deadline,kind}));}catch{}}
  response(r){if(r.status===402){this.throttle('quota_exceeded',30*60000,true);return;}if(r.status===429){let seconds=Number(r.headers?.get?.('Retry-After'));this.throttle('rate_limited',Math.max(60000,Math.min(30*60000,Number.isFinite(seconds)&&seconds>0?seconds*1000:5*60000)),true);return;}if(r.status>=500){this.networkFailure();return;}if(r.ok){this.failures=0;if(this.kind==='network_backoff'){this.kind='';this.until=0;}}}
  networkFailure(){this.failures=Math.min(5,this.failures+1);this.throttle('network_backoff',Math.min(300000,15000*2**(this.failures-1)));}
  error(){const p=this.blocked();if(!p)return null;return Object.assign(new Error(p.kind==='quota_exceeded'?'云端流量额度已用完，已暂停自动请求，资料仍保留。':'云端连接暂时繁忙，已减少重试频率。'),{code:p.kind,status:p.kind==='quota_exceeded'?402:429});}
}
const plain=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const validTag=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function uniqueStrings(v){return Array.isArray(v)&&v.every(x=>typeof x==='string'&&x.length>0)&&new Set(v).size===v.length;}
export class PickDeltaReader {
  constructor(rpc,store){this.rpc=rpc;this.store=store;this.etag=null;this.generation=0;}
  reset(){this.generation++;this.etag=null;}
  versions(){return Object.fromEntries([...this.store.rows].map(([id,row])=>[id,row.revision]));}
  validate(r){if(r?.protocol!=='ledger_picks_delta_v1'||!validTag(r.etag)||typeof r.changed!=='boolean'||typeof r.needsVersions!=='boolean'||!Number.isSafeInteger(r.count)||r.count<0||!Array.isArray(r.rows)||!uniqueStrings(r.removed))throw Error('INVALID_PICK_DELTA');return r;}
  async refresh(){const g=this.generation;let known=this.etag?null:this.versions();let r=this.validate(await this.rpc('ledger_picks_sync',{p_etag:this.etag,p_known:known}));if(g!==this.generation)return false;
    if(!r.changed){if(!this.etag||r.etag!==this.etag||r.rows.length||r.removed.length||r.needsVersions)throw Error('INVALID_PICK_UNCHANGED');return false;}
    if(r.needsVersions){known=this.versions();r=this.validate(await this.rpc('ledger_picks_sync',{p_etag:this.etag,p_known:known}));if(g!==this.generation)return false;}
    if(!r.changed){if(r.etag!==this.etag||r.rows.length||r.removed.length||r.needsVersions)throw Error('INVALID_PICK_UNCHANGED');return false;}
    if(r.needsVersions||!known)throw Error('INVALID_PICK_DELTA');
    const ids=new Set();for(const row of r.rows){if(!plain(row)||typeof row.id!=='string'||!row.id||ids.has(row.id)||!Number.isSafeInteger(row.revision)||row.revision<1)throw Error('INVALID_PICK_ROW');ids.add(row.id);}
    if(r.removed.some(id=>ids.has(id)||!Object.hasOwn(known,id)))throw Error('INVALID_PICK_REMOVED');
    const expected=new Set(Object.keys(known));for(const id of r.removed)expected.delete(id);for(const id of ids)expected.add(id);if(expected.size!==r.count)throw Error('INVALID_PICK_COUNT');
    // Do not let an older response erase a row saved locally during the request.
    for(const id of r.removed)if(this.store.rows.get(id)?.revision===known[id])this.store.rows.delete(id);
    this.store.apply(r.rows);this.etag=r.etag;return true;
  }
}
export class MetadataDeltaReader {
  constructor(call){this.call=call;this.rows=new Map();}
  async snapshot(){const known=Object.fromEntries([...this.rows].map(([key,x])=>[key,x.tag]));const r=await this.call('ledger_tx_delta',{p_known:known});
    if(r?.protocol!=='ledger_snapshot_delta_v1'||typeof r.fingerprint!=='string'||!/^ledger-fingerprint-v1:[a-f0-9]{64}$/.test(r.fingerprint)||!Number.isSafeInteger(r.count)||r.count<0||!Array.isArray(r.rows)||!Array.isArray(r.subtitles)||!uniqueStrings(r.removed))throw Error('INVALID_METADATA_DELTA');
    const next=new Map(this.rows),seen=new Set();for(const key of r.removed){if(!next.has(key))throw Error('INVALID_METADATA_REMOVED');next.delete(key);}
    for(const x of r.rows){const row=x?.row,key=x?.key;if(!plain(row)||!['works','logs','days'].includes(row.coll)||typeof row.id!=='string'||!row.id||key!==row.coll+'/'+row.id||!validTag(x.tag)||!plain(row.data)||row.deleted!==false||typeof row.version!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.version)||seen.has(key)||r.removed.includes(key))throw Error('INVALID_METADATA_ROW');seen.add(key);next.set(key,{tag:x.tag,row:structuredClone(row)});}
    if(next.size!==r.count)throw Error('INVALID_METADATA_COUNT');
    for(const h of r.subtitles){if(!plain(h)||typeof h.id!=='string'||!h.id||typeof h.deleted!=='boolean'||typeof h.version!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(h.version)||!validTag(h.etag))throw Error('INVALID_SUBTITLE_HEADER');}
    if(new Set(r.subtitles.map(h=>h.id)).size!==r.subtitles.length)throw Error('INVALID_SUBTITLE_HEADER');
    const rows=[...next.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,v])=>structuredClone(v.row));this.rows=next;
    return {protocol:'ledger_snapshot_v1',full:true,fingerprint:r.fingerprint,rows,subtitles:r.subtitles};
  }
}
