// Client-side companion; no SATROUTE server source. Apache-2.0 submission candidate.
'use strict';
const USDC='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH='0x4200000000000000000000000000000000000006';
const ALLOWANCE='0x0000000000001ff3684f28c67538d4d072c22734';
const REGISTRY='0x00000000000004533fe15556b1e086bb1a72ceae';
const MAX=(1n<<256n)-1n;
const assert=(ok,msg)=>{if(!ok)throw new Error(msg)};
const addr=v=>{assert(typeof v==='string'&&/^0x[0-9a-f]{40}$/i.test(v)&&!/^0x0{40}$/i.test(v),'Invalid address');return v.toLowerCase()};
const uint=(v,positive=true)=>{assert(typeof v==='string'&&/^(0|[1-9][0-9]{0,77})$/.test(v),'Invalid amount');const n=BigInt(v);assert(n<=MAX&&(!positive||n>0n),'Amount out of bounds');return n};
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const abiWord=(s,offset)=>{assert(Number.isSafeInteger(offset)&&offset>=0&&offset*2+64<=s.length,'ABI truncated');return s.slice(offset*2,offset*2+64)};
const num=(s,o)=>BigInt('0x'+abiWord(s,o));
const aw=w=>{assert(/^0{24}[a-f0-9]{40}$/.test(w),'Invalid ABI address');return addr('0x'+w.slice(24))};
const bounded=(n,max)=>{assert(n>=0n&&n<=BigInt(max),'ABI out of bounds');return Number(n)};
const pad=n=>Math.ceil(n/32)*32;
function input(raw){
  assert(raw&&raw.acceptFee===true,'Explicit 5 bps commission opt-in required');
  const taker=addr(raw.taker),recipient=addr(raw.recipient),sellToken=addr(raw.sellToken),buyToken=addr(raw.buyToken);
  assert(taker!==recipient,'Use an independent customer wallet');
  assert((sellToken===USDC&&buyToken===WETH)||(sellToken===WETH&&buyToken===USDC),'Base USDC/WETH only');
  return Object.freeze({taker,recipient,sellToken,buyToken,sellAmount:uint(raw.sellAmount).toString(),maxGasWei:uint(raw.maxGasWei).toString(),acceptFee:true});
}
function quoteURL(i){const p=new URLSearchParams({chainId:'8453',sellToken:i.sellToken,buyToken:i.buyToken,sellAmount:i.sellAmount,taker:i.taker,slippageBps:'50',swapFeeRecipient:i.recipient,swapFeeBps:'5',swapFeeToken:USDC});return 'https://api.0x.org/swap/allowance-holder/quote?'+p;}
async function requestQuote(raw,key,fetcher=fetch){const i=input(raw);assert(typeof key==='string'&&key.trim()===key&&key.length>0,'Customer 0x API key required');const start=Date.now();const r=await fetcher(quoteURL(i),{headers:{'0x-api-key':key,'0x-version':'v2'},redirect:'error',signal:AbortSignal.timeout(10000)});assert(r.ok,'0x quote unavailable (HTTP '+r.status+')');return {quote:await r.json(),expires:start+30000};}
function inspect(raw,q){
  const i=input(raw);assert(q&&q.liquidityAvailable===true,'Liquidity unavailable');
  if(q.chainId!==undefined)assert(q.chainId===8453,'Wrong quote chain');
  if(q.taker!==undefined)assert(addr(q.taker)===i.taker,'Wrong quote wallet');
  assert(addr(q.sellToken)===i.sellToken&&addr(q.buyToken)===i.buyToken&&uint(q.sellAmount)===uint(i.sellAmount),'Quote input mismatch');
  const out=uint(q.buyAmount),min=uint(q.minBuyAmount);assert(min<=out&&min*10000n>=out*9950n-10000n,'Minimum receipt outside 0.5% slippage policy');
  const f=q.fees?.integratorFee;assert(f&&addr(f.token)===USDC&&f.type==='volume','Invalid integrator fee');const fee=uint(f.amount);
  if(q.fees.integratorFees!==undefined){const a=q.fees.integratorFees;assert(Array.isArray(a)&&a.length===1&&addr(a[0].token)===USDC&&a[0].amount===f.amount&&a[0].type==='volume','Unexpected extra integrator fees');}
  const extra=[];for(const k of ['zeroExFee','gasFee']){const v=q.fees[k];if(v!=null){const token=addr(v.token);assert(token===USDC||token===WETH,'Unsupported fee asset');extra.push({kind:k,token,amount:uint(v.amount,false).toString()});}}
  const gross=i.sellToken===USDC?uint(i.sellAmount):out+fee+extra.filter(x=>x.token===USDC).reduce((a,x)=>a+uint(x.amount,false),0n);
  const expected=gross*5n/10000n;assert(expected>0n&&fee>=expected-1n&&fee<=expected+1n,'Commission not consistent with 5 bps');
  assert(q.issues&&q.issues.simulationIncomplete===false&&Array.isArray(q.issues.invalidSourcesPassed)&&q.issues.invalidSourcesPassed.length===0,'Quote simulation incomplete or invalid source');
  assert(q.issues.balance==null,'Quote reports insufficient balance');
  if(q.issues.allowance!=null){assert(addr(q.issues.allowance.spender)===ALLOWANCE,'Wrong spender');}
  assert(addr(q.allowanceTarget)===ALLOWANCE,'Wrong allowance target');
  const t=q.transaction;assert(t&&addr(t.to)===ALLOWANCE&&uint(t.value,false)===0n,'Invalid transaction target/value');
  const data=String(t.data).toLowerCase();assert(/^0x2213bc0b(?:[0-9a-f]{2})+$/.test(data)&&data.length<=262144,'Unsupported AllowanceHolder calldata');
  const b=data.slice(10),target=aw(abiWord(b,96));
  assert(aw(abiWord(b,0))===target&&aw(abiWord(b,32))===i.sellToken&&num(b,64)===uint(i.sellAmount)&&num(b,128)===160n,'Outer calldata mismatch');
  const len=bounded(num(b,160),131072);assert(b.length===2*(192+pad(len))&&/^0*$/.test(b.slice(2*(192+len))),'Noncanonical outer ABI');
  const inner=b.slice(384,384+len*2);assert(inner.startsWith('1fff991f'),'Unsupported Settler method');const body=inner.slice(8);
  assert(aw(abiWord(body,0))===i.taker&&aw(abiWord(body,32))===i.buyToken&&num(body,64)===min&&num(body,96)===160n,'Recipient, token or minimum mismatch');
  const size=body.length/2,count=bounded(num(body,160),64);assert(count>0,'Empty action list');let next=count*32,matches=0;
  for(let k=0;k<count;k++){
    const offset=bounded(num(body,192+k*32),size);assert(offset===next,'Noncanonical action offsets');const start=192+offset;const alen=bounded(num(body,start),size);assert(alen>=4&&start+32+pad(alen)<=size,'Invalid action size');
    const a=body.slice((start+32)*2,(start+32+alen)*2);assert(/^0*$/.test(body.slice((start+32+alen)*2,(start+32+pad(alen))*2)),'Invalid action padding');next+=32+pad(alen);
    if(!a.startsWith('38c9c147'))continue;
    const basic=a.slice(8);assert(num(basic,128)===160n,'Invalid BASIC offset');const clen=bounded(num(basic,160),basic.length/2);assert(basic.length===2*(192+pad(clen))&&/^0*$/.test(basic.slice((192+clen)*2)),'Invalid BASIC encoding');
    const call=basic.slice(384,384+clen*2);if(!call.startsWith('a9059cbb'))continue;
    assert(clen===68,'Invalid transfer call');const dest=aw(call.slice(8,72));if(dest!==i.recipient)continue;
    matches++;assert(aw(abiWord(basic,0))===USDC&&aw(abiWord(basic,64))===USDC&&num(basic,32)===500n&&num(basic,96)===36n&&BigInt('0x'+call.slice(72,136))===0n,'Unexpected fee action');
  }
  assert(192+next===size&&matches===1,'Fee recipient not uniquely encoded');
  return Object.freeze({i,target,to:ALLOWANCE,data,value:'0',gas:uint(t.gas).toString(),expectedOut:out.toString(),minOut:min.toString(),fee:fee.toString(),extra:Object.freeze(extra),networkFee:q.totalNetworkFee==null?null:uint(q.totalNetworkFee,false).toString()});
}
async function preflight(p,provider,expires){
  assert(Date.now()<expires,'Quote expired');assert((await provider.getNetwork()).chainId===8453,'Wrong RPC chain');
  const block=await provider.getBlockNumber();const cur=aw((await provider.call({to:REGISTRY,data:'0x6352211e'+word(2)},block)).slice(2).toLowerCase());
  if(cur!==p.target){const prev=aw((await provider.call({to:REGISTRY,data:'0xe2603dc2'+word(2)},block)).slice(2).toLowerCase());assert(prev===p.target,'Unregistered Settler');}
  assert(await provider.getCode(p.i.taker)==='0x','Only EOA wallets supported');assert(await provider.getCode(ALLOWANCE)!=='0x'&&await provider.getCode(p.target)!=='0x','Missing contract code');
  const owner=p.i.taker.slice(2).padStart(64,'0'),spender=ALLOWANCE.slice(2).padStart(64,'0');
  const bal=BigInt(await provider.call({to:p.i.sellToken,data:'0x70a08231'+owner}));const allowance=BigInt(await provider.call({to:p.i.sellToken,data:'0xdd62ed3e'+owner+spender}));
  assert(bal>=uint(p.i.sellAmount),'Insufficient token balance');assert(allowance===uint(p.i.sellAmount),'Set exact allowance to official AllowanceHolder separately; no automatic approval');
  const tx={from:p.i.taker,to:p.to,data:p.data,value:0};await provider.call(tx);const est=BigInt((await provider.estimateGas(tx)).toString());const quoted=uint(p.gas);const gasLimit=((est>quoted?est:quoted)*120n+99n)/100n;
  const rates=await provider.getFeeData();assert(rates.maxFeePerGas&&rates.maxPriorityFeePerGas,'EIP-1559 gas quote unavailable');const maxFeePerGas=BigInt(rates.maxFeePerGas.toString()),tip=BigInt(rates.maxPriorityFeePerGas.toString());assert(maxFeePerGas>0n&&tip>=0n&&tip<=maxFeePerGas,'Invalid gas pricing');
  assert(gasLimit*maxFeePerGas<=uint(p.i.maxGasWei),'Execution gas exceeds user cap');assert(BigInt((await provider.getBalance(p.i.taker)).toString())>=gasLimit*maxFeePerGas,'Insufficient ETH for gas');assert(Date.now()<expires,'Quote expired');
  return {gasLimit:gasLimit.toString(),maxFeePerGas:maxFeePerGas.toString(),maxPriorityFeePerGas:tip.toString()};
}
const TRANSFER='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
function net(logs,token,wallet){const topic='0x'+wallet.slice(2).padStart(64,'0');let n=0n;for(const l of logs){if(l.removed||String(l.address).toLowerCase()!==token||l.topics?.length!==3||l.topics[0].toLowerCase()!==TRANSFER)continue;assert(/^0x[0-9a-f]{64}$/i.test(l.data),'Invalid Transfer log');const v=BigInt(l.data);if(l.topics[1].toLowerCase()===topic)n-=v;if(l.topics[2].toLowerCase()===topic)n+=v;}return n;}
function verifyReceipt(p,tx,receipt,hash,finalized,canonical){assert(tx&&receipt&&finalized&&canonical,'Missing chain evidence');assert(tx.hash.toLowerCase()===hash.toLowerCase()&&receipt.transactionHash.toLowerCase()===hash.toLowerCase()&&tx.blockHash===receipt.blockHash&&canonical.hash===receipt.blockHash&&Number(receipt.blockNumber)<=Number(BigInt(finalized.number)),'Unfinalized or mismatched receipt');assert(addr(tx.from)===p.i.taker&&addr(tx.to)===p.to&&addr(receipt.from)===p.i.taker&&addr(receipt.to)===p.to&&tx.data.toLowerCase()===p.data&&BigInt(tx.value.toString())===0n,'Transaction differs from quote');if(receipt.status===0)return {status:'reverted',commission:'0'};assert(receipt.status===1&&receipt.logs.every(l=>!l.removed&&l.transactionHash.toLowerCase()===hash.toLowerCase()&&l.blockHash===receipt.blockHash),'Invalid receipt');const fee=net(receipt.logs,USDC,p.i.recipient);assert(fee===uint(p.fee)&&-net(receipt.logs,p.i.sellToken,p.i.taker)===uint(p.i.sellAmount)&&net(receipt.logs,p.i.buyToken,p.i.taker)>=uint(p.minOut),'Customer movements or commission unverified');return {status:'finalized',commission:fee.toString()};}
async function execute(p,expires,approval,deps){
  assert(approval==='SWAP '+p.i.sellAmount+' '+p.i.recipient,'Exact explicit confirmation required');
  assert(Date.now()<expires,'Quote expired');
  const gas=await preflight(p,deps.provider,expires);
  const [nonce,latest]=await Promise.all([deps.provider.getTransactionCount(p.i.taker,'pending'),deps.provider.getTransactionCount(p.i.taker,'latest')]);
  assert(Number.isSafeInteger(nonce)&&nonce===latest,'Pending wallet transaction; reconcile first');
  // Reserve durably before signing; the reservation is never automatically cleared.
  await deps.reserve({p,expires,nonce,gas,state:'reserved'});
  assert(Date.now()<expires,'Quote expired after reservation');
  const tx={chainId:8453,type:2,nonce,to:p.to,data:p.data,value:0,...gas};
  const signed=await deps.sign(tx);
  const hash=await deps.validateSigned(signed,tx,p.i.taker);
  assert(/^0x[0-9a-f]{64}$/i.test(hash),'Invalid signed hash');
  // Record hash before network submission; a timeout is never permission to retry.
  await deps.record({state:'signed',hash});
  assert(Date.now()<expires,'Quote expired before broadcast; do not broadcast');
  const result=await deps.broadcast(signed);
  assert(result&&String(result.hash).toLowerCase()===hash.toLowerCase(),'Unexpected broadcast result; reconcile the stored hash');
  await deps.record({state:'submitted',hash});
  return hash;
}
module.exports={execute,USDC,WETH,ALLOWANCE,REGISTRY,input,quoteURL,requestQuote,inspect,preflight,verifyReceipt};
