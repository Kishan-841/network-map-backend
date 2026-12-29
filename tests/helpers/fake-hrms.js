import { createServer } from 'node:http'
import { encodePassword } from '../../src/lib/hrms/parse.js'

/**
 * A stand-in for the HRMS (HRMThread "EasyPay") with the behaviour seen live on 29 Dec 2026: login form with hidden
 * fields, session cookie, one POST = person + month, someone who left always shows their last month. Made-up people.
 *
 * people: [{ code, name, leftOn?: 'YYYY-MM-DD', days: { 'YYYY-MM-DD': ["In:10:04 AM", …] } }]
 */
export const FAKE_LOGIN = { company: 'DEMO', username: 'viewer', password: 'pa$$ wörd' }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;')

export async function startFakeHrms({ people, today, port = 0 }) {
  const log = { logins: 0, reads: [], paths: new Set() }
  const control = { killSessionAfter: null, down: false, wrongPersonFor: null }
  let session = 0
  let live = null

  const loginPage = () => `<html><form method="post" action="./loginmain.aspx?1=1&amp;code=DEMO" id="form1">
    <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="vs-login" /><input type="hidden" name="hdnPwd" id="hdnPwd" value="" />
    <input name="txtCompanyCode" type="text" id="txtCompanyCode" /><input name="txtLoginPassword" type="password" id="txtLoginPassword" /></form></html>`

  const calendar = (person, month) => {
    const iso = (d) => d.split('-').map(Number)
    const shownMonth = person.leftOn ? person.leftOn.slice(0, 7) : month
    const [y, m] = iso(shownMonth)
    const count = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const focus = person.leftOn ? iso(person.leftOn) : month === today.slice(0, 7) ? iso(today) : [y, m, 15]
    const cells = Array.from({ length: count }, (_, i) => {
      const dd = String(i + 1).padStart(2, '0')
      const items = person.days[`${shownMonth}-${dd}`] ?? []
      const raw = `[${items.map((x) => `'${x}'`).join(',')}]`
      return `<td class="rcDay" onmouseover="ShowToolTip(event,this,${esc(raw)}, &#39;${dd} ${MONTHS[m - 1]} ${y}&#39;)" onmouseout="HideToolTip()"><a><div class='msgcntr'><span class='date' onclick='return AddLeaveApplication("${dd}-${m}-${y}")'>${i + 1}</span></div></a></td>`
    })
    return `<html><script>function ShowToolTip(event, cell, arr, caldate) {}</script><form method="post" action="./Preview_CalendarView.aspx" id="form1">
      <input type="hidden" name="__VIEWSTATE" value="vs-cal" />
      <input name="rcbEmployee" type="text" class="rcbInput" id="rcbEmployee_Input" value="${esc(`${person.name}  (${person.code})`)}" />
      <input id="rcbEmployee_ClientState" name="rcbEmployee_ClientState" type="hidden" />
      <ul class="rcbList">${people.map((p) => `<li class="rcbItem">${esc(`${p.name}  (${p.code})`)}</li>`).join('')}</ul>
      <input type="hidden" name="calSchedule_SD" id="calSchedule_SD" value="[]" />
      <input type="hidden" name="calSchedule_AD" id="calSchedule_AD" value="[[2023,6,7],${JSON.stringify(person.leftOn ? iso(person.leftOn) : [9999, 12, 31])},${JSON.stringify(focus)}]" />
      <input type="hidden" name="hdnMonthStartDate" id="hdnMonthStartDate" value="${month}-01" />
      <input type="submit" name="btnApplyLeave" value="Apply leave" />
      <table><tr>${cells.join('</tr><tr>')}</tr></table></form>
      <script>Sys.Application.add_init(function(){$create(X,{"itemData":[${people.map((p, i) => `{"value":"${7000 + i}"}`).join(',')}],"n":1})});</script></html>`
  }

  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const form = new URLSearchParams(body)
    const path = new URL(req.url, 'http://x').pathname
    log.paths.add(`${req.method} ${path}`)
    if (control.down) return void res.writeHead(500).end('down')
    const signedIn = live != null && (req.headers.cookie ?? '').includes(`sid=${live}`)
    if (path === '/EasyPay/view/loginmain.aspx') {
      if (req.method === 'GET') return void res.writeHead(200, { 'set-cookie': 'ASP=1; path=/' }).end(loginPage())
      log.logins += 1
      const ok = form.get('__VIEWSTATE') === 'vs-login' && form.get('txtCompanyCode') === FAKE_LOGIN.company && form.get('txtLoginUsername') === FAKE_LOGIN.username && form.get('hdnPwd') === encodePassword(FAKE_LOGIN.password)
      if (!ok || form.has('txtLoginPassword')) return void res.writeHead(200).end(loginPage())
      live = `s${++session}`
      return void res.writeHead(302, { 'set-cookie': `sid=${live}; path=/; HttpOnly`, location: '/EasyPay/view/mdimain.aspx' }).end()
    }
    if (!signedIn) return void res.writeHead(302, { location: '/EasyPay/view/loginmain.aspx' }).end()
    if (path === '/EasyPay/view/mdimain.aspx') return void res.end('<html>menu</html>')
    if (path === '/EasyPay/view/error.aspx') return void res.end('<html>Invalid access</html>')
    if (path === '/EasyPay/view/Preview_CalendarView.aspx') {
      // Live: a request that does not say it came from inside the site is refused (29 Dec 2026).
      if (!(req.headers.referer ?? '').includes('/EasyPay/view/')) return void res.writeHead(302, { location: '/EasyPay/view/error.aspx?errmode=InvalidAccess6' }).end()
      if (req.method === 'GET') return void res.end(calendar(people[0], today.slice(0, 7)))
      if (form.has('btnApplyLeave') || form.get('__EVENTTARGET') !== 'rcbEmployee') return void res.writeHead(400).end('not a read')
      if (control.killSessionAfter != null && control.killSessionAfter-- === 0) {
        control.killSessionAfter = null
        live = null
        return void res.writeHead(302, { location: '/EasyPay/view/loginmain.aspx' }).end()
      }
      let person = people[JSON.parse(form.get('__EVENTARGUMENT')).Index]
      const month = form.get('hdnMonthStartDate').slice(0, 7)
      log.reads.push(`${person.code} ${month}`)
      if (control.wrongPersonFor === person.code) person = people.find((p) => p !== person)
      return void res.end(calendar(person, month))
    }
    res.writeHead(404).end()
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${server.address().port}`, log, control, people, close: () => new Promise((r) => server.close(r)) }
}
