import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import {
  confirm,
  formatError,
  formatStepHeader,
  formatSuccess,
  formatWarning,
  multiSelect,
  runWithRetry,
  secretInput,
  select,
  textInput,
  type PromptReadable,
  type PromptWritable,
} from '../src/cli/prompts.js'
import { CliError } from '../src/cli/util.js'

function createMockTty(interactive = true) {
  const input = new PassThrough() as PassThrough & PromptReadable
  const output = new PassThrough() as PassThrough & PromptWritable
  let rawMode = false
  const rawTransitions: boolean[] = []
  let written = ''
  input.isTTY = interactive
  input.isRaw = false
  input.setRawMode = (mode: boolean) => {
    rawMode = mode
    input.isRaw = mode
    rawTransitions.push(mode)
  }
  output.isTTY = interactive
  output.on('data', (chunk: Buffer) => {
    written += chunk.toString('utf8')
  })
  return {
    input,
    output,
    getOutput: () => written,
    getRawMode: () => rawMode,
    rawTransitions,
    sendKeys: (seq: string) => {
      setImmediate(() => input.write(seq))
    },
  }
}

test('select supports arrow keys, j/k navigation, skipping disabled options, and Enter confirm', async () => {
  const tty = createMockTty(true)
  const promise = select(
    'Pick a runtime',
    [
      { value: 'native', label: 'Native', detail: 'built-in' },
      { value: 'pi', label: 'Pi', disabled: true, disabledReason: 'not installed' },
      { value: 'codex', label: 'Codex' },
      { value: 'dsh', label: 'DSH' },
    ],
    { input: tty.input, output: tty.output, interactive: true },
  )

  // Down skips disabled 'pi' -> lands on 'codex'; 'j' moves to 'dsh'; Up moves back to 'codex'; Enter confirms
  tty.sendKeys('\x1b[Bj\x1b[A\r')
  const picked = await promise
  assert.equal(picked, 'codex')
  assert.ok(tty.getOutput().includes('❯'))
  assert.equal(tty.getRawMode(), false)
})

test('select rejects with CliError on Ctrl+C', async () => {
  const tty = createMockTty(true)
  const promise = select(
    'Pick one',
    [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
    { input: tty.input, output: tty.output, interactive: true },
  )
  tty.sendKeys('\u0003')
  await assert.rejects(promise, (err: unknown) => err instanceof CliError && /Cancelled/.test(err.message))
  assert.equal(tty.getRawMode(), false)
})

test('multiSelect supports space toggle, locked items that cannot be unchecked, and defaults', async () => {
  const tty = createMockTty(true)
  const promise = multiSelect(
    'Select runtimes to enable',
    [
      { value: 'native', label: 'Native', locked: true, lockedReason: 'always enabled' },
      { value: 'pi', label: 'Pi', checked: true },
      { value: 'codex', label: 'Codex', checked: false },
      { value: 'dsh', label: 'DSH', disabled: true, disabledReason: 'missing' },
    ],
    { input: tty.input, output: tty.output, interactive: true },
  )

  // Try to uncheck locked 'native' (Space) -> stays checked;
  // Down to 'pi' -> Space unchecks 'pi';
  // Down to 'codex' -> Space checks 'codex';
  // Enter confirms ['native', 'codex']
  tty.sendKeys(' \x1b[B \x1b[B \r')
  const selected = await promise
  assert.deepEqual(selected, ['native', 'codex'])
  assert.ok(tty.getOutput().includes('[x]'))
  assert.ok(tty.getOutput().includes('[ ]'))
  assert.equal(tty.getRawMode(), false)
})

test('TTY input with redirected output uses numbered single-select and rejects unavailable choices', async () => {
  const tty = createMockTty()
  tty.output.isTTY = false
  const picked = select('Pick a runtime', [
    { value: 'native', label: 'Native', disabled: true, disabledReason: 'not installed' },
    { value: 'pi', label: 'Pi' },
    { value: 'codex', label: 'Codex' },
  ], { input: tty.input, output: tty.output, defaultValue: 'native', requireTTY: true })
  setImmediate(() => {
    tty.input.write('1\n')
    setImmediate(() => tty.input.write('Codex\n'))
  })

  assert.equal(await picked, 'codex')
  assert.match(tty.getOutput(), /1\. Native.*not installed/)
  assert.match(tty.getOutput(), /Select an option \[2\]/)
  assert.match(tty.getOutput(), /Option 1 is unavailable/)
  assert.doesNotMatch(tty.getOutput(), /\x1b/)
  assert.deepEqual(tty.rawTransitions, [])
})

test('redirected-output multi-select preserves defaults, locked choices, validation and option order', async () => {
  const tty = createMockTty()
  tty.output.isTTY = false
  const choices = [
    { value: 'native', label: 'Native', locked: true },
    { value: 'pi', label: 'Pi', checked: true },
    { value: 'missing', label: 'Missing', disabled: true, disabledReason: 'not installed' },
    { value: 'codex', label: 'Codex' },
    { value: 'dsh', label: 'DSH' },
  ]
  const opts = { input: tty.input, output: tty.output, defaultValues: ['codex', 'missing'], minSelected: 2, requireTTY: true }
  const defaults = multiSelect('Select runtimes', choices, opts)
  tty.sendKeys('\n')
  assert.deepEqual(await defaults, ['native', 'pi', 'codex'])

  const changed = multiSelect('Select runtimes', choices, opts)
  setImmediate(() => {
    tty.input.write('none\n')
    setImmediate(() => {
      tty.input.write('3,4\n')
      setImmediate(() => tty.input.write('5, 4 5\n'))
    })
  })
  assert.deepEqual(await changed, ['native', 'codex', 'dsh'])
  assert.match(tty.getOutput(), /\[x\] 1\. Native \(always enabled\)/)
  assert.match(tty.getOutput(), /Select at least 2 items/)
  assert.match(tty.getOutput(), /Option 3 is unavailable/)
  assert.doesNotMatch(tty.getOutput(), /\x1b/)
  assert.deepEqual(tty.rawTransitions, [])
})

test('redirected-output numbered selection cancels when terminal input closes', async () => {
  const tty = createMockTty()
  tty.output.isTTY = false
  const result = select('Select', [{ value: 'x', label: 'X' }], { input: tty.input, output: tty.output })
  tty.input.end()
  await assert.rejects(result, /Cancelled\./)
})

test('redirected-output secret input still masks the answer', async () => {
  const tty = createMockTty()
  tty.output.isTTY = false
  const result = secretInput('Token', { input: tty.input, output: tty.output })
  tty.sendKeys('fake-credential\r')
  assert.equal(await result, 'fake-credential')
  assert.match(tty.getOutput(), /Token: \*+/)
  assert.doesNotMatch(tty.getOutput(), /fake-credential|\x1b/)
  assert.deepEqual(tty.rawTransitions, [true, false])
})

test('secretInput masks characters without echoing plaintext and supports backspace + validation', async () => {
  const tty = createMockTty(true)
  const secret = 'ghp_superSecret123'
  const promise = secretInput('GitHub PAT', {
    input: tty.input,
    output: tty.output,
    interactive: true,
    validate: (val) => (val.length < 5 ? 'Token too short' : null),
  })

  // First attempt too short -> retries inline; second attempt types secret + typo + backspace + Enter
  setImmediate(() => {
    tty.input.write('bad\r')
    setImmediate(() => {
      tty.input.write(`${secret}X\u007f\r`)
    })
  })

  const value = await promise
  assert.equal(value, secret)
  const out = tty.getOutput()
  assert.ok(!out.includes(secret), 'plaintext secret must never be echoed to output')
  assert.ok(out.includes('*'), 'mask characters should be echoed')
  assert.ok(out.includes('✗ Token too short'))
  assert.equal(tty.getRawMode(), false)
})

test('textInput and confirm work interactively with defaults and validation', async () => {
  const tty1 = createMockTty(true)
  const textPromise = textInput('Domain', {
    input: tty1.input,
    output: tty1.output,
    interactive: true,
    defaultValue: 'mcp.example.com',
    validate: (v) => (v.includes('.') ? null : 'Must contain a dot'),
  })
  setImmediate(() => {
    tty1.input.write('invalid\n')
    setImmediate(() => tty1.input.write('\n'))
  })
  assert.equal(await textPromise, 'mcp.example.com')

  const tty2 = createMockTty(true)
  const confirmPromise = confirm('Continue?', {
    input: tty2.input,
    output: tty2.output,
    interactive: true,
    defaultValue: true,
  })
  setImmediate(() => tty2.input.write('n\n'))
  assert.equal(await confirmPromise, false)
})

test('non-TTY / non-interactive fallbacks return defaults cleanly without raw mode', async () => {
  const tty = createMockTty(false)

  assert.equal(
    await select('Pick', [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], {
      defaultValue: 'b',
      input: tty.input,
      output: tty.output,
      interactive: false,
    }),
    'b',
  )

  assert.deepEqual(
    await multiSelect(
      'Runtimes',
      [
        { value: 'native', label: 'Native', locked: true },
        { value: 'pi', label: 'Pi', checked: true },
        { value: 'codex', label: 'Codex', checked: false },
      ],
      { input: tty.input, output: tty.output, interactive: false },
    ),
    ['native', 'pi'],
  )

  assert.equal(
    await textInput('Host', { defaultValue: '127.0.0.1', input: tty.input, output: tty.output, interactive: false }),
    '127.0.0.1',
  )

  assert.equal(
    await confirm('Proceed?', { defaultValue: true, input: tty.input, output: tty.output, interactive: false }),
    true,
  )

  assert.equal(
    await secretInput('Token', {
      nonInteractiveFallback: 'ghp_from_env',
      input: tty.input,
      output: tty.output,
      interactive: false,
    }),
    'ghp_from_env',
  )

  await assert.rejects(
    secretInput('Token', { input: tty.input, output: tty.output, interactive: false }),
    (err: unknown) => err instanceof CliError && /requires a TTY/.test(err.message),
  )
  assert.deepEqual(tty.rawTransitions, [], 'non-TTY fallbacks must never touch raw mode')
})

test('formatting helpers and runWithRetry support step-level retry, skip, and non-interactive fail-fast', async () => {
  assert.equal(formatStepHeader(2, 5, 'Connect GitHub'), '[2/5] Connect GitHub')
  assert.equal(formatSuccess('Done'), '✓ Done')
  assert.equal(formatWarning('Heads up'), '! Heads up')
  assert.equal(formatError('Failed'), '✗ Failed')

  // Interactive retry succeeds on attempt 2
  const tty = createMockTty(true)
  let calls = 0
  const retried = await runWithRetry(
    'Verify token',
    async () => {
      calls += 1
      if (calls === 1) throw new CliError('Token rejected', 'Check scopes')
      return 'ok-token'
    },
    {
      input: tty.input,
      output: tty.output,
      interactive: true,
      confirmFn: async () => true,
    },
  )
  assert.deepEqual(retried, { ok: true, value: 'ok-token', attempts: 2 })
  assert.ok(tty.getOutput().includes('✗ Verify token: Token rejected'))
  assert.ok(tty.getOutput().includes('Check scopes'))

  // Interactive allowSkip returns skipped result when user declines retry
  const skipped = await runWithRetry(
    'Optional step',
    async () => {
      throw new Error('temporary network error')
    },
    {
      input: tty.input,
      output: tty.output,
      interactive: true,
      allowSkip: true,
      confirmFn: async () => false,
    },
  )
  assert.equal(skipped.ok, false)
  if (!skipped.ok) assert.equal(skipped.skipped, true)

  // Non-interactive fails fast without retrying
  let nonInteractiveCalls = 0
  await assert.rejects(
    runWithRetry(
      'Strict step',
      async () => {
        nonInteractiveCalls += 1
        throw new Error('boom')
      },
      { input: tty.input, output: tty.output, interactive: false },
    ),
    /boom/,
  )
  assert.equal(nonInteractiveCalls, 1)
})
