// Heartbeat badges, pure (no DOM): the facts behind the hero badges and the
// proof numbers. Tested in studio.test.js; rendered by dist/live.js.
const fmt = n => Number(n).toLocaleString('en-GB')
export const sol = l => (Number(l)/1e9).toLocaleString('en-GB',{maximumFractionDigits:4})
export const clock = s => [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':')

/** d: {proof, live (GET /api/live body or null), source}. Only provided facts become badges. */
export function badges(d){
  if(!d?.proof)return []
  const p = d.proof, out = []
  if(p.vectors?.total)out.push({key:'vectors', href:'#numbers', value:`${fmt(p.vectors.matched)}/${fmt(p.vectors.total)}`, text:'test vectors matched'})
  if(p.programs)out.push({key:'programs', href:'#verify', value:fmt(p.programs), text:'programs verified byte for byte'})
  if(p.split?.bytes)out.push({key:'bytes', href:'#numbers', value:fmt(p.split.bytes), text:'bytes per fee split'})
  if(d.live?.wall?.paintings != null)out.push({key:'wall', href:'#wall', value:fmt(d.live.wall.paintings), text:'paintings on the wall'})
  if(d.live?.dailyPay?.poolLamports)out.push({key:'pool', href:'#paid', value:sol(d.live.dailyPay.poolLamports)+' SOL', text:'Daily pay pool'})
  if(d.live?.dailyPay?.secondsToPayout != null)out.push({key:'payout', href:'#paid', value:clock(d.live.dailyPay.secondsToPayout), text:'until today’s round closes'})
  return out
}
