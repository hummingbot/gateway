// Optional local interactive Gateway companion. No HTTP execution route or automatic approval.
'use strict';
const fs=require('node:fs');const path=require('node:path');const os=require('node:os');const readline=require('node:readline/promises');
const c=require('./satroute-core.cjs');
const fail=msg=>{throw new Error(msg)};
function journal(wallet){const dir=path.join(os.homedir(),'.satroute-gateway');fs.mkdirSync(dir,{recursive:true,mode:0o700});const file=path.join(dir,wallet.toLowerCase()+'.json');
 const durable=(name,value,flag)=>{const fd=fs.openSync(name,flag,0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}};
 return {file,read:()=>JSON.parse(fs.readFileSync(file,'utf8')),reserve:(data)=>durable(file,data,'wx'),record:(data)=>{const temp=file+'.'+process.pid+'.tmp';durable(temp,{...JSON.parse(fs.readFileSync(file,'utf8')),...data},'wx');fs.renameSync(temp,file);},exists:()=>fs.existsSync(file)};
}
async function main(){
 const [mode,wallet,symbol,atomic,recipient,gasCap]=process.argv.slice(2);
 if(!['quote','swap','reconcile'].includes(mode)||!/^0x[0-9a-f]{40}$/i.test(wallet||''))fail('Usage: node scripts/satroute-swap.cjs quote|swap WALLET USDC|WETH SELL_ATOMIC FEE_RECIPIENT MAX_L2_GAS_WEI; or reconcile WALLET');
 const j=journal(wallet);
 // Gateway's existing encrypted local wallet and configured Base provider; no raw key input.
 const {Ethereum}=require('../dist/chains/ethereum/ethereum.js');const {utils}=require('ethers');
 const eth=await Ethereum.getInstance('base');const provider=eth.provider;
 if((await provider.getNetwork()).chainId!==8453)fail('Wrong Gateway network');
 if(mode==='reconcile'){
  const row=j.read();if(!row.hash)fail('Reservation has no transaction hash. Inspect wallet activity before archiving.');
  const [tx,r,final]=await Promise.all([provider.getTransaction(row.hash),provider.getTransactionReceipt(row.hash),provider.send('eth_getBlockByNumber',['finalized',false])]);
  if(!tx||!r||!final||r.blockNumber>Number(BigInt(final.number))){console.log('Not finalized. Do not resubmit.');return;}
  const canonical=await provider.getBlock(r.blockNumber);const result=c.verifyReceipt(row.p,tx,r,row.hash,final,canonical);j.record({...result,state:result.status});console.log(JSON.stringify({hash:row.hash,...result,journal:j.file},null,2));return;
 }
 if(!['USDC','WETH'].includes(symbol))fail('Sell token must be USDC or WETH');
 if(!process.stdin.isTTY||!process.stdout.isTTY)fail('Interactive local terminal required');
 if(mode==='swap'&&j.exists())fail('Existing wallet journal: reconcile or inspect and archive it manually before a new trade');
 const rl=readline.createInterface({input:process.stdin,output:process.stdout});
 try{
  console.log('Optional 0.05% USDC commission to '+recipient+'; no auto approval. Network and 0x fees are separate.');
  const accepted=await rl.question('Type ACCEPT 5 BPS to request a commission-bearing quote: ');if(accepted!=='ACCEPT 5 BPS')return;
  const i=c.input({taker:wallet,recipient,sellToken:symbol==='USDC'?c.USDC:c.WETH,buyToken:symbol==='USDC'?c.WETH:c.USDC,sellAmount:atomic,maxGasWei:gasCap,acceptFee:true});
  const {quote,expires}=await c.requestQuote(i,process.env.ZEROX_API_KEY);
  const p=c.inspect(i,quote);
  console.log(JSON.stringify({sellToken:i.sellToken,sellAtomic:i.sellAmount,buyToken:i.buyToken,estimatedBuyAtomic:p.expectedOut,minBuyAtomic:p.minOut,commissionUSDCAtomic:p.fee,commissionRecipient:i.recipient,otherFees:p.extra,networkFeeEstimateWei:p.networkFee,expiry:new Date(expires).toISOString()},null,2));
  if(mode==='quote')return;
  const gas=await c.preflight(p,provider,expires);console.log('Execution gas cap '+i.maxGasWei+' wei (L2 execution only; Base L1 data fees are additional). Latest gas parameters:',gas);
  const confirmation=await rl.question('Type SWAP '+i.sellAmount+' '+i.recipient+' to sign and submit this exact swap: ');
  if(confirmation!=='SWAP '+i.sellAmount+' '+i.recipient){console.log('Cancelled.');return;}
  const w=await eth.getWallet(i.taker);if(w.address.toLowerCase()!==i.taker)fail('Wallet mismatch');
  const hash=await c.execute(p,expires,confirmation,{provider,reserve:j.reserve,record:j.record,sign:tx=>w.signTransaction(tx),validateSigned:(signed,expected,owner)=>{const t=utils.parseTransaction(signed);if(t.from?.toLowerCase()!==owner||t.to?.toLowerCase()!==expected.to||t.chainId!==8453||t.nonce!==expected.nonce||t.type!==2||t.value.toString()!=='0'||t.data.toLowerCase()!==expected.data||t.gasLimit.toString()!==expected.gasLimit||t.maxFeePerGas?.toString()!==expected.maxFeePerGas||t.maxPriorityFeePerGas?.toString()!==expected.maxPriorityFeePerGas)fail('Signed transaction differs from approved quote');return utils.keccak256(signed);},broadcast:signed=>eth.broadcastSignedTransaction(signed)});
  console.log('Submitted '+hash+'. Run reconcile before any new trade. This is not proof of revenue.');
 }finally{rl.close();}
}
main().then(()=>{process.exitCode=0;}).catch(e=>{console.error('Stopped. Inspect journal and wallet before any retry. '+(e instanceof Error?e.message:'Unknown error'));process.exitCode=1;});
