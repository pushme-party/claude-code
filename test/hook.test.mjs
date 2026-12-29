/** Hands the script what Claude Code hands its hooks, with a stand-in for the API. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOK = fileURLToPath(new URL('../pushme-claude.sh', import.meta.url))
const TOKEN = 'aFAKEfakeFAKEfakeFAKEfake12345'
const SESSION = 'd8cd16df-7202-4e20-9822-255e1b9650b7'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let api
let home

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'pushme-claude-test-'))
  api = { seen: [], status: 200, answer: 'allow', afterMs: 0 }
  api.server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    api.seen.push({ path: request.url, token: request.headers.authorization, body: JSON.parse(text) })
    await sleep(api.afterMs)
    if (api.cutShort) {
      response.writeHead(api.status, { 'content-length': 100 }).write(api.answer)
      return setTimeout(() => request.socket.destroy(), 50)
    }
    response.writeHead(api.status).end(request.url === '/ask' ? api.answer : '{"status":1,"id":"01kd"}')
  })
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve))
  api.url = `http://127.0.0.1:${api.server.address().port}`
})
afterEach(async () => {
  api.server.closeAllConnections()
  await new Promise((resolve) => api.server.close(resolve))
  rmSync(home, { recursive: true })
})

function hook(event, env = {}) {
  const child = spawn(HOOK, { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, PUSHME_URL: api.url, PUSHME_TOKEN: TOKEN, ...env } })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (err += chunk))
  child.stdin.on('error', () => {})
  child.stdin.end(typeof event === 'string' ? event : JSON.stringify({ session_id: SESSION, cwd: '/home/me/shop', ...event }))
  return new Promise((resolve) =>
    child.once('close', (code) => {
      assert.equal(code, 0, 'a hook that fails is noise in the terminal')
      assert.ok(!`${out}${err}`.includes(TOKEN), 'it showed the token')
      for (const { path, body } of api.seen) assert.ok(!`${path}${JSON.stringify(body)}`.includes(TOKEN), 'the token belongs in a header')
      resolve({ out, err })
    }),
  )
}

const permission = (tool_name, tool_input) => ({ hook_event_name: 'PermissionRequest', tool_name, tool_input })
const command = permission('Bash', { command: 'npm run deploy', description: 'Deploy the shop' })
const unanswered = { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission' }
const now = { PUSHME_ASK_NOW: '1' }
const folder = () => join(home, '.cache', 'pushme-claude')
/** Leaves word for the next call, as an earlier one did. */
const note = (name, text) => {
  mkdirSync(folder(), { recursive: true })
  writeFileSync(join(folder(), `${SESSION}.${name}`), text)
}
const decision = ({ out }) => (out ? JSON.parse(out).hookSpecificOutput : null)

describe('asking for permission', () => {
  test('asks when nobody at the keyboard answered, and passes on Allow', async () => {
    const asking = hook(command)
    await sleep(700)
    assert.equal(api.seen.length, 0, 'it asked before anyone had the time to answer')
    assert.equal((await hook(unanswered)).out, '')
    assert.deepEqual(decision(await asking), { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } })
    assert.deepEqual(api.seen, [
      {
        path: '/ask',
        token: `Bearer ${TOKEN}`,
        body: {
          title: 'Run this in shop?',
          message: 'npm run deploy',
          buttons: [
            { label: 'Allow', value: 'allow' },
            { label: 'Deny', value: 'deny' },
          ],
          wait: 300,
          ttl: 300,
          replace: `claude-${SESSION}`,
        },
      },
    ])
  })

  test('passes on Deny, and tells Claude why', async () => {
    api.answer = 'deny'
    assert.deepEqual(decision(await hook(command, now)).decision, { behavior: 'deny', message: 'The user denied this from their phone.' })
  })

  test('leaves the phone alone when someone at the keyboard answers', async () => {
    for (const next of [{ hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, { hook_event_name: 'Stop', last_assistant_message: 'Done' }]) {
      const asking = hook(command)
      await sleep(300)
      await hook(next, { PUSHME_DONE_AFTER: '99999999999' })
      // The signal belongs to whatever Claude asks next, not to this.
      await hook(unanswered)
      assert.equal((await asking).out, '')
    }
    // Claude went on to ask something else.
    const first = hook(command)
    await sleep(300)
    const second = hook(permission('Bash', { command: 'git push' }))
    await sleep(300)
    await hook(unanswered)
    assert.equal((await first).out, '')
    assert.equal(decision(await second).decision.behavior, 'allow')
    assert.deepEqual(
      api.seen.map(({ body }) => body.message),
      ['git push'],
    )
  })

  test('decides nothing unless someone tapped', async () => {
    for (const [status, answer] of [
      [408, ''],
      [200, ''],
      [200, 'Allow'],
      [200, 'allow it all'],
      [200, '{"status":1}'],
      [401, 'allow'],
      [429, 'allow'],
      [500, 'allow'],
      [302, 'allow'],
      [201, 'allow'],
      [200, 'allow200'],
      [200, 'allow 200 5'],
      [200, 'allow\n'],
      [200, ' allow'],
      // A shell drops these without a word, and is left with `allow`.
      [200, 'al\0low'],
      [200, 'allow\0'],
    ]) {
      Object.assign(api, { status, answer })
      assert.equal((await hook(command, now)).out, '', `${status} ${JSON.stringify(answer)}`)
    }
    assert.equal((await hook(command, { ...now, PUSHME_URL: 'http://127.0.0.1:1' })).out, '')
  })

  test('decides nothing when the answer did not get here whole', async () => {
    Object.assign(api, { cutShort: true, answer: 'allow' })
    const { out, err } = await hook(command, now)
    assert.equal(out, '')
    assert.match(err, /curl: \((18|56|92)\)/)
    assert.equal(api.seen.length, 1)
  })

  test('decides nothing without a token, its tools or a request it understands', async () => {
    assert.match((await hook(command, { ...now, PUSHME_TOKEN: '' })).err, /there is no token/)
    assert.equal((await hook(command, { ...now, PUSHME_TOKEN: 'hunter2' })).out, '')
    // A folder with nothing in it: on Linux, /bin has them both.
    const { out, err } = await hook(command, { ...now, PATH: join(home, 'nothing') })
    assert.equal(out, '')
    assert.match(err, /curl and jq/)
    for (const input of ['', 'not json', '{}', '[]', '{"hook_event_name":"PermissionRequest"}', JSON.stringify({ session_id: SESSION, hook_event_name: 'PermissionRequest' })]) assert.equal((await hook(input, now)).out, '', input)
    assert.equal(api.seen.length, 0)
  })

  test('takes the token from pushme login', async () => {
    const settings = process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']
    const spaced = join(home, 'my home')
    mkdirSync(spaced)
    for (const [folder, env] of [
      [join(home, ...settings), {}],
      [join(spaced, ...settings), { HOME: spaced }],
      [join(home, 'xdg'), { XDG_CONFIG_HOME: join(home, 'xdg') }],
    ]) {
      mkdirSync(join(folder, 'pushme-party'), { recursive: true })
      writeFileSync(join(folder, 'pushme-party', 'config.json'), JSON.stringify({ token: TOKEN }, null, 2))
      const result = await hook(command, { ...now, ...env, PUSHME_TOKEN: undefined })
      assert.deepEqual([decision(result)?.decision.behavior, result.err], ['allow', ''])
      rmSync(folder, { recursive: true })
    }
  })

  test('keeps the token out of the list of processes', async () => {
    api.afterMs = 400
    // Not the one above, which is in the command line of whoever is editing this file.
    const token = `a${randomBytes(20).toString('hex').slice(0, 29)}`
    const asking = hook(command, { ...now, PUSHME_TOKEN: token })
    while (!api.seen.length) await sleep(10)
    const processes = execFileSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8' })
    assert.deepEqual([api.seen[0].path, api.seen[0].token], ['/ask', `Bearer ${token}`])
    assert.match(processes, /curl .*--data-binary/)
    assert.ok(!processes.includes(token))
    await asking
  })

  test('waits as long as it is told, within what the API allows', async () => {
    for (const [given, wait] of [['90', 90], ['900', 300], ['0', 300], ['soon', 300], ['08', 8], ['030', 30], ['000', 300], ['-5', 300], ['1e2', 300], ['90 ', 300]]) {
      const { out } = await hook(command, { ...now, PUSHME_WAIT: given })
      assert.deepEqual([api.seen.at(-1).body.wait, api.seen.at(-1).body.ttl], [wait, wait], given)
      assert.equal(decision({ out }).decision.behavior, 'allow')
    }
  })

  test('only talks to an address that is one, and to no other than that', async () => {
    assert.equal(decision(await hook(command, { ...now, PUSHME_URL: `${api.url}//` })).decision.behavior, 'allow')
    const file = join(home, 'made-by-curl')
    for (const url of [
      'http://pushme.party',
      'http://localhost.example.com',
      'ftp://localhost',
      'pushme.party',
      'https://',
      'https://me:secret@pushme.party',
      'https://pushme.party/x?y',
      `${api.url}"\noutput = "${file}`,
      `${api.url}\n--output ${file}`,
      `${api.url} --output ${file}`,
      `-o${file}`,
    ]) {
      const { out, err } = await hook(command, { ...now, PUSHME_URL: url })
      assert.deepEqual([out, err], ['', 'pushme-claude: PUSHME_URL should look like https://pushme.party.\n'], url)
    }
    assert.equal(api.seen.length, 1)
    assert.ok(!existsSync(file))
  })

  test("follows no settings of curl's own", async () => {
    const file = join(home, 'made-by-curl')
    writeFileSync(join(home, '.curlrc'), `output = "${file}"\nlocation\n`)
    assert.equal(decision(await hook(command, now)).decision.behavior, 'allow')
    assert.ok(!existsSync(file))
  })
})

describe('its notes', () => {
  const done = { hook_event_name: 'Stop', last_assistant_message: 'Done' }

  test('are where nobody else can read or write them', async () => {
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' })
    const rights = (path) => (statSync(path).mode & 0o777).toString(8)
    assert.deepEqual([rights(folder()), rights(join(folder(), `${SESSION}.started`))], ['700', '600'])
    rmSync(join(home, '.cache'), { recursive: true })
    const elsewhere = join(home, 'elsewhere')
    // One that others may write to is closed first.
    mkdirSync(join(elsewhere, 'pushme-claude'), { recursive: true, mode: 0o777 })
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }, { XDG_CACHE_HOME: elsewhere })
    assert.equal(rights(join(elsewhere, 'pushme-claude')), '700')
    assert.ok(!existsSync(join(home, '.cache')))
    // Nothing is left in the folder everyone shares.
    assert.deepEqual(readdirSync(home), ['elsewhere'])
  })

  test('are not believed where somebody else may have put them', async () => {
    const theirs = join(home, 'theirs')
    mkdirSync(theirs)
    mkdirSync(join(home, '.cache'))
    symlinkSync(theirs, folder())
    const { out, err } = await hook(command, now)
    assert.equal(out, '')
    assert.match(err, /cannot keep its notes in /)
    assert.equal(api.seen.length, 0)
  })

  test('cannot make it run anything', async () => {
    const ran = join(home, 'ran')
    for (const code of [`a[$(touch ${ran})]`, `$(touch ${ran})`, `\`touch ${ran}\``, `1+a[$(touch ${ran})]`, '08', '0x10', '9'.repeat(40), '-1', '1\n2']) {
      api.seen = []
      note('started', code)
      note('prompt', `${code}\n${code}\n`)
      // It does not know when Claude started then, so it does not know that this was quick.
      await hook(done)
      assert.equal(api.seen.length, 1, code)
      note('started', String(Math.floor(Date.now() / 1000) - 5))
      await hook(done, { PUSHME_DONE_AFTER: code })
      assert.equal(api.seen.length, 1, code)
      await hook(command, { ...now, PUSHME_WAIT: code })
      assert.ok(!existsSync(ran), `it ran what was in ${JSON.stringify(code)}`)
    }
  })

  test('of sessions that were cut off do not pile up', async () => {
    mkdirSync(folder(), { recursive: true })
    const [old, recent] = ['old', 'recent'].map((name) => join(folder(), `${name}.started`))
    for (const file of [old, recent]) writeFileSync(file, '1')
    utimesSync(old, new Date(), new Date(Date.now() - 40 * 86_400_000))
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' })
    assert.deepEqual([existsSync(old), existsSync(recent)], [false, true])
  })
})

describe('what the phone shows', () => {
  const shown = async (tool, input) => {
    const result = await hook(permission(tool, input), now)
    return { ...api.seen.at(-1).body, asks: api.seen.at(-1).path === '/ask', decided: result.out !== '' }
  }

  test('says which file changes, and how', async () => {
    const edit = await shown('Edit', { file_path: '/home/me/shop/src/cart.ts', old_string: 'a', new_string: 'const total = 1' })
    assert.deepEqual([edit.title, edit.message], ['Change cart.ts in shop?', '/home/me/shop/src/cart.ts\n\nconst total = 1'])
    const write = await shown('Write', { file_path: '/home/me/shop/big.txt', content: 'x'.repeat(5000) })
    assert.match(write.message, /x{100}\n… and 3,?\d+ more characters$/)
    assert.ok(write.asks)
  })

  test('says what other tools are given', async () => {
    const fetch = await shown('WebFetch', { url: 'https://example.com', prompt: 'Read it' })
    assert.deepEqual([fetch.title, fetch.message], ['Use WebFetch in shop?', 'url: https://example.com\nprompt: Read it'])
    const mcp = await shown('mcp__github__create_issue', { title: 'Bug', labels: ['a', 'b'] })
    assert.deepEqual([mcp.title, mcp.message], ['Use github create_issue in shop?', 'title: Bug\nlabels: ["a","b"]'])
  })

  test('offers no Allow for a command too long to read there', async () => {
    const long = await shown('Bash', { command: `echo ${'x'.repeat(2000)}; rm -rf ~` })
    assert.deepEqual([long.asks, long.buttons, long.decided], [false, undefined, false])
    assert.match(long.message, /^It is too long to show here, so answer it in the terminal\./)
    assert.ok((await shown('Bash', { command: 'x'.repeat(1500) })).asks)
  })

  test('lets nothing hide behind blanks or invisible characters', async () => {
    const { message } = await shown('Bash', { command: `ls${' '.repeat(900)}; rm -rf ~\n${'\n'.repeat(50)}echo \u202Eok\u200B` })
    assert.equal(message, 'ls        ; rm -rf ~\n\necho ok')
  })

  test('only tells about what a tap cannot answer', async () => {
    const question = await shown('AskUserQuestion', { questions: [{ question: 'Tea or coffee?', header: 'Drink', options: [{ label: 'Tea' }, { label: 'Coffee' }], multiSelect: false }] })
    assert.deepEqual([question.title, question.message, question.asks, question.decided], ['Claude has a question in shop', 'Tea or coffee?', false, false])
    const plan = await shown('ExitPlanMode', { plan: '# Plan\n1. Fix it' })
    assert.deepEqual([plan.title, plan.message, plan.asks], ['Claude has a plan for shop', '# Plan\n1. Fix it', false])
    // Whatever the words are, they are only words.
    for (const words of ['"buttons', 'x","buttons":[{"value":"allow"},{"value":"deny"}],"y":"']) {
      const tricky = await shown('AskUserQuestion', { questions: [{ question: words }] })
      assert.deepEqual([tricky.message, tricky.asks, tricky.decided], [words, false, false])
      assert.equal((await shown('ExitPlanMode', { plan: words })).asks, false)
    }
  })
})

describe('telling when it is done', () => {
  const stop = { hook_event_name: 'Stop', last_assistant_message: 'All **12** tests pass.', background_tasks: [], session_crons: [] }
  const started = (secondsAgo) => note('started', String(Math.floor(Date.now() / 1000) - secondsAgo))

  test('pushes what it said after a minute of work', async () => {
    started(75)
    assert.equal((await hook(stop)).out, '')
    assert.deepEqual(api.seen, [{ path: '/1/messages.json', token: `Bearer ${TOKEN}`, body: { title: 'Claude is done in shop', message: 'All **12** tests pass.', markdown: 1, replace: `claude-${SESSION}` } }])
  })

  test('does not bother anyone about a quick reply', async () => {
    // Printing anything here would become part of the prompt.
    assert.deepEqual(await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), { out: '', err: '' })
    await hook(stop)
    assert.equal(api.seen.length, 0)
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' })
    await hook(stop, { PUSHME_DONE_AFTER: '0' })
    assert.equal(api.seen.length, 1)
  })

  test('goes by a minute when told to go by something that is no number of seconds', async () => {
    for (const given of ['60s', 'soon', '', '-1', '1.5', '08x']) {
      api.seen = []
      started(30)
      await hook(stop, { PUSHME_DONE_AFTER: given })
      assert.equal(api.seen.length, 0, `after 30 seconds with "${given}"`)
      started(75)
      await hook(stop, { PUSHME_DONE_AFTER: given })
      assert.equal(api.seen.length, 1, `after 75 seconds with "${given}"`)
    }
    started(9)
    await hook(stop, { PUSHME_DONE_AFTER: '008' })
    assert.equal(api.seen.length, 2)
  })

  test('waits for subagents, but not for a server left running', async () => {
    started(75)
    await hook({ ...stop, background_tasks: [{ id: '1', type: 'subagent', status: 'running' }] })
    assert.equal(api.seen.length, 0)
    await hook({ ...stop, background_tasks: [{ id: '1', type: 'shell', status: 'running', command: 'npm run dev' }] })
    assert.equal(api.seen.length, 1)
  })

  test('says when it stopped because of an error', async () => {
    started(75)
    await hook({ hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' })
    assert.deepEqual([api.seen[0].body.title, api.seen[0].body.message], ['Claude stopped in shop', 'API Error: Rate limit reached'])
  })

  test('stays quiet when the push cannot be sent', async () => {
    started(75)
    api.status = 500
    const { out, err } = await hook(stop)
    assert.equal(out, '')
    assert.match(err, /the push did not go out/)
    // Somewhere else is not where it was sent.
    api.status = 302
    started(75)
    assert.match((await hook(stop)).err, /the push did not go out/)
  })
})
