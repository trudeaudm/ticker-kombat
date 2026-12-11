/* Ticker Kombat wallet picker.
   - Base Account: one-tap sign-up with a passkey (no app, extension or seed phrase), and the same
     button signs in people who already have a Base or Coinbase wallet. Keys stay with the player;
     Ticker Kombat never holds them.
   - Any browser wallet the page can see (EIP-6963: MetaMask, Rabby, Coinbase Wallet extension, …).
   When the server has gas sponsorship on (/api/wallet/config), Base Account players also get:
   - free gas through /api/paymaster, so bets need no ETH;
   - Quick bets: a Base Account sub account for this site. The first bet asks the player to approve a
     spend limit from their main account; after that bets go through without a popup each time.
   Exposes window.TKWallet. Pages keep their own `eth` variable and set it from pick(). */
(()=>{
 const SDK_SRC='/vendor/base-account-2.6.0.min.js';
 const SDK_SRI='sha384-DNBwtXm4do92aT9ti14+PEDNkrikClcyGA7x7UolT2UoB0+wSKTqs6jBSH837C9H';
 const BASE_ID=8453;
 const found=new Map();
 addEventListener('eip6963:announceProvider',e=>{const d=e.detail;if(d&&d.info&&d.provider)found.set(d.info.uuid||d.info.rdns,d)});
 dispatchEvent(new Event('eip6963:requestProvider'));
 let cfg={};const cfgP=fetch('/api/wallet/config').then(r=>r.ok?r.json():{}).catch(()=>({})).then(j=>cfg=j||{});
 let sdkP=null;
 function loadSdk(){
  if(window.createBaseAccountSDK)return Promise.resolve();
  return sdkP||(sdkP=new Promise((ok,no)=>{const s=document.createElement('script');s.src=SDK_SRC;s.integrity=SDK_SRI;s.crossOrigin='anonymous';s.async=true;
   s.onload=()=>ok();s.onerror=()=>{sdkP=null;no(new Error('Could not load Base Account'))};document.head.appendChild(s)}));
 }
 let baseProv=null;
 function baseProvider(){return baseProv||(baseProv=makeBase().catch(e=>{baseProv=null;throw e}))}
 async function makeBase(){
  await Promise.all([loadSdk(),cfgP]);
  const pm=cfg.paymaster?location.origin+'/api/paymaster':null;
  const quick=!!(pm&&cfg.quick);
  const sdk=window.createBaseAccountSDK({appName:'Ticker Kombat',appLogoUrl:location.origin+'/card.png',appChainIds:[BASE_ID],
   ...(pm?{paymasterUrls:{[BASE_ID]:pm}}:{}),
   ...(quick?{subAccounts:{creation:'on-connect',defaultAccount:'sub',funding:'spend-permissions'}}:{})});
  const p=sdk.getProvider();
  if(quick)return p;
  /* Quick bets off (Render env QUICK_BETS unset): bets come straight from the player's main Base Account.
     The site sub account had no USDC of its own, so each bet asked the main account to fund it, and in the
     Coinbase Wallet app that request failed with "Error generating transaction... enough funds".
     A player who connected while Quick bets were on may still get [sub account, main account]: use the main one. */
  const main=a=>Array.isArray(a)&&a.length>1?a.slice(1):a;
  return new Proxy(p,{get(t,k){
   if(k==='request')return async args=>{const r=await t.request(args);return args&&(args.method==='eth_accounts'||args.method==='eth_requestAccounts')?main(r):r};
   const v=t[k];return typeof v==='function'?v.bind(t):v}});
 }
 /* Warm up the SDK as soon as the picker opens (and at idle for returning Base players), so the
    passkey popup opens straight from the tap. Points-only visitors never download it. */
 const warm=()=>{baseProvider().catch(()=>{})};
 let used=false;try{used=localStorage.getItem('tk.base')==='1'}catch(e){}
 if(used){if('requestIdleCallback' in window)requestIdleCallback(warm,{timeout:4000});else setTimeout(warm,2500)}

 /* Base Builder Code bc_td3eycyx (ERC-8021): bets, approvals and claims end their calldata with this suffix so Base
    attributes them to Ticker Kombat. Contracts ignore calldata past their arguments, so nothing else changes.
    The server can change it (Render env BUILDER_CODE, "off" = none) through /api/wallet/config.
    Attribution is auxiliary and never blocks a bet: if a wallet refuses the suffixed request, the same request goes
    again without it, and later requests from that wallet skip the suffix. A cancel (4001) is never retried, but the
    next 2 minutes go without the suffix, in case the wallet showed an error the player could only dismiss. */
 const BUILDER='62635f74643365796379780b0080218021802180218021802180218021',MARK='80218021802180218021802180218021';
 const sfx=()=>{const s=typeof cfg.builder==='string'?cfg.builder:BUILDER;return /^([0-9a-f]{2})+$/i.test(s)?s.toLowerCase():''};
 const noSfx=new WeakSet(),pause=new WeakMap();
 const tagData=(d,s)=>{d=d==null||d===''?'0x':String(d);if(!/^0x([0-9a-fA-F]{2})*$/.test(d))throw new Error('bad data');return d.toLowerCase().endsWith(MARK)?d:d+s};
 function tagArgs(a,s){
  const p=a.params&&a.params[0];if(!p||typeof p!=='object')return null;
  if(a.method==='eth_sendTransaction')return {...a,params:[{...p,data:tagData(p.data,s)},...a.params.slice(1)]};
  if(a.method==='wallet_sendCalls'&&Array.isArray(p.calls)){
   const cap={...(p.capabilities||{}),dataSuffix:{value:'0x'+s,optional:true}};
   return {...a,params:[{...p,calls:p.calls.map(c=>({...c,data:tagData(c.data,s)})),capabilities:cap},...a.params.slice(1)]}}
  return null}
 /* Use in place of provider.request(args) for eth_sendTransaction and wallet_sendCalls. */
 function attributed(p,args){
  let a2=null;try{const s=sfx();if(s&&p&&!noSfx.has(p)&&!(Date.now()<(pause.get(p)||0)))a2=tagArgs(args,s)}catch(e){a2=null}
  if(!a2)return p.request(args);
  return p.request(a2).catch(async e=>{
   if(e&&(e.code===4001||e.code===4100)){try{pause.set(p,Date.now()+120000)}catch(_){}throw e}
   console.log('[tk] wallet refused the builder code suffix, sending without it',e);
   const r=await p.request(args);try{noSfx.add(p)}catch(_){}return r})}

 const T={kind:null,name:'',provider:null,main:null,attributed,
  quick:()=>T.kind==='base'&&!!cfg.paymaster&&!!cfg.quick,
  /* EIP-5792 capabilities for wallet_sendCalls: free gas for Base Account when sponsorship is on. */
  caps:()=>T.kind==='base'&&cfg.paymaster?{paymasterService:{url:location.origin+'/api/paymaster'}}:undefined,
  /* After eth_requestAccounts: with Quick bets the list is [site sub account, main Base Account]. */
  setAccounts(a){T.main=T.kind==='base'&&cfg.quick&&a&&a[1]?a[1]:null},
  pick, warm, restore, remember};
 window.TKWallet=T;

 /* Stay connected across pages and reloads: remember which wallet the player picked, and on each page load ask it
    for its accounts without a popup (eth_accounts). Pages call restore() at start and treat a result like pick()
    followed by a successful eth_requestAccounts. disconnect: remember(null). */
 function remember(w){try{if(w)localStorage.setItem('tk.w',w);else localStorage.removeItem('tk.w')}catch(e){}}
 /* Signed in with Base last time but that session is gone, inside a wallet's own browser: use that wallet instead. */
 async function restoreInjected(){try{remember('injected:');const r=await restore();if(!r)remember('base');return r}catch(e){return null}}
 async function restore(){
  let w=null;try{w=localStorage.getItem('tk.w')}catch(e){}
  if(!w&&window.ethereum)w='injected:'; // a wallet's in-app browser (Base app, Coinbase Wallet, MetaMask) injects one
  if(!w)return null;
  try{
   let p=null,kind='injected',name='Wallet';
   if(w==='base'){p=await baseProvider();kind='base';name='Base Account'}
   else{
    const id=w.slice(9);dispatchEvent(new Event('eip6963:requestProvider'));await new Promise(r=>setTimeout(r,150));
    const d=[...found.values()].find(x=>id&&(x.info.rdns===id||x.info.name===id));
    p=d?d.provider:window.ethereum;if(d)name=d.info.name||name;
   }
   if(!p)return null;
   const a=await Promise.race([p.request({method:'eth_accounts'}),new Promise((_,no)=>setTimeout(()=>no(new Error('timeout')),6000))]);
   if(!a||!a[0])return w==='base'&&inWalletBrowser()?restoreInjected():null;
   Object.assign(T,{kind,name,provider:p,main:null});T.setAccounts(a);
   return {provider:p,accounts:a};
  }catch(e){return null}
 }

 let css=false;
 function style(){if(css)return;css=true;const s=document.createElement('style');s.textContent=`
.tkw-bg{position:fixed;inset:0;z-index:1000;background:rgba(0,10,40,.72);display:grid;place-items:center;padding:16px}
.tkw{width:min(420px,100%);max-height:calc(100svh - 32px);overflow:auto;background:var(--panel,#001a5c);border:3px solid var(--edge,#2a5cff);border-radius:16px;padding:18px;color:#fff;font:15px/1.45 Inter,system-ui,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.5)}
.tkw h3{margin:0 0 4px;font:400 20px/1.1 Bungee,Impact,sans-serif;letter-spacing:-.01em}
.tkw p{margin:0 0 12px;color:var(--mute,#b9c6ff);font-size:13px}
.tkw button.tkw-o{display:flex;align-items:center;gap:12px;width:100%;text-align:left;margin:0 0 10px;padding:10px 14px;min-height:56px}
.tkw button.tkw-o img,.tkw .tkw-i{width:32px;height:32px;border-radius:8px;flex:none;object-fit:contain}
.tkw .tkw-i{display:grid;place-items:center;background:#0000ff;color:#fff;font:800 18px/1 Inter,sans-serif}
.tkw button.tkw-o small{display:block;font-weight:600;font-size:12px;opacity:.75;line-height:1.3}
.tkw button.tkw-x{background:transparent;color:var(--mute,#b9c6ff);box-shadow:none;min-height:40px;width:100%}
.tkw small.tkw-on{display:inline;margin-left:6px;font-size:11px;opacity:1;color:#0a7a2f}
.tkw .tkw-h{margin:6px 0 8px;font:10px/1 'Press Start 2P',monospace;color:var(--mute,#b9c6ff)}`;document.head.appendChild(s)}
 const esc=x=>String(x).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
 /* Opens the picker. Resolves to {provider,kind,name} or null if closed. */
 /* The remembered choice: 'base', 'injected:<rdns or name>', or null. */
 function chosen(){try{return localStorage.getItem('tk.w')}catch(e){return null}}
 /* Inside a wallet's own browser (Coinbase Wallet, Base app, MetaMask mobile...) the page gets that wallet injected.
    There it is the default, so a player who never picked Sign in with Base lands on the wallet they're already in. */
 function inWalletBrowser(){const e=window.ethereum;return !!e&&(!!e.isCoinbaseBrowser||/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent||''))}
 /* Opens the picker. Resolves to {provider,kind,name} or null if closed.
    The wallet in use (or remembered) is listed first, highlighted and marked; in a wallet's in-app browser with no
    explicit choice, that wallet comes first instead of Sign in with Base. */
 function pick(){
  style();warm();dispatchEvent(new Event('eip6963:requestProvider'));
  return new Promise(done=>{
   const list=[...found.values()];
   if(!list.length&&window.ethereum)list.push({info:{name:window.ethereum.isCoinbaseWallet?'Coinbase Wallet':window.ethereum.isMetaMask?'MetaMask':'Browser wallet',icon:''},provider:window.ethereum});
   const icon=i=>/^data:image\/(png|svg\+xml|webp|jpeg|gif);/.test(i||'')?`<img alt="" src="${esc(i)}">`:'<span class="tkw-i">◆</span>';
   const quick=!!(cfg.paymaster&&cfg.quick),gas=!!cfg.paymaster;
   const w=chosen(),wid=w&&w.startsWith('injected:')?w.slice(9):null;
   const isCur=d=>(T.provider&&T.kind==='injected'&&d.provider===T.provider)||(wid!=null&&(wid===''?d.provider===window.ethereum:(d.info.rdns===wid||d.info.name===wid)));
   let cur=list.findIndex(isCur);
   const baseCur=T.kind==='base'||(w==='base'&&cur<0);
   if(cur<0&&!baseCur&&list.length&&inWalletBrowser()){cur=list.findIndex(d=>d.provider===window.ethereum);if(cur<0)cur=0}
   const walletsFirst=cur>=0&&!baseCur;
   const tag=on=>on?' <small class="tkw-on">✓ '+(T.provider?'Connected':'Last used')+'</small>':'';
   const baseBtn=`<button class="tkw-o${walletsFirst?' ghost':''}" data-k="base"><span class="tkw-i" style="background:#0000ff">■</span><span>Sign in with Base${tag(baseCur)}<small>New here? Create an account with a passkey in one tap, no app or seed phrase. Already have Base or Coinbase Wallet? Same button.${gas?' Gas is on us.':''}${quick?' Quick bets skip the popup after your first bet.':''}</small></span></button>`;
   const walletBtns=list.length?`<div class="tkw-h">${walletsFirst&&inWalletBrowser()?'THIS APP\'S WALLET':'BROWSER WALLETS'}</div>`+list.map((d,i)=>`<button class="tkw-o${i===cur&&walletsFirst?'':' ghost'}" data-k="${i}">${icon(d.info.icon)}<span>${esc(d.info.name||'Wallet')}${tag(i===cur&&walletsFirst)}</span></button>`).join(''):'<p>Use MetaMask or another wallet? Open this page in its in-app browser, or install its extension.</p>';
   const bg=document.createElement('div');bg.className='tkw-bg';
   bg.innerHTML=`<div class="tkw" role="dialog" aria-modal="true" aria-labelledby="tkw-t">
    <h3 id="tkw-t">Connect to fight</h3>
    <p>Bets are real USDC on Base. Your keys stay with you; Ticker Kombat never holds your funds.</p>
    ${walletsFirst?walletBtns+'<div class="tkw-h">OR</div>'+baseBtn:baseBtn+walletBtns}
    <button class="tkw-x" data-k="x">Not now</button></div>`;
   const close=v=>{bg.remove();removeEventListener('keydown',key);done(v)};
   const key=e=>{if(e.key==='Escape')close(null)};addEventListener('keydown',key);
   bg.onclick=async e=>{
    if(e.target===bg)return close(null);
    const b=e.target.closest('[data-k]');if(!b)return;const k=b.dataset.k;
    if(k==='x')return close(null);
    if(k==='base'){b.disabled=true;try{const p=await baseProvider();Object.assign(T,{kind:'base',name:'Base Account',provider:p,main:null});try{localStorage.setItem('tk.base','1')}catch(e){}remember('base');close(T)}catch(err){b.disabled=false;b.querySelector('small:last-child').textContent='Base Account could not load. Check your connection and try again.'}return}
    const d=list[+k];if(!d)return;Object.assign(T,{kind:'injected',name:d.info.name||'Wallet',provider:d.provider,main:null});remember('injected:'+(d.info.rdns||d.info.name||''));close(T);
   };
   document.body.appendChild(bg);(bg.querySelector(walletsFirst?`[data-k="${cur}"]`:'[data-k="base"]')||bg.querySelector('[data-k]')).focus();
  });
 }
})();
