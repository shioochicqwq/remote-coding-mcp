import { CliError } from './util.js'

export type FlagType = 'string' | 'number' | 'boolean' | 'list'

export interface ParsedFlags {
  flags: Record<string, string | number | boolean | string[] | undefined>
  positional: string[]
}

function readString(name: string, value: string | undefined): string {
  if (value === undefined) throw new CliError(`Option --${name} requires a value.`)
  return value
}

/** Tiny strict flag parser: --flag, --flag=value, --flag value, repeated list flags. */
export function parseFlags(argv: readonly string[], definitions: Record<string, FlagType>): ParsedFlags {
  const flags: Record<string, string | number | boolean | string[] | undefined> = {}
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (!token.startsWith('--') || token === '--') {
      positional.push(token)
      continue
    }
    const body = token.slice(2)
    const equals = body.indexOf('=')
    const name = equals >= 0 ? body.slice(0, equals) : body
    const inline = equals >= 0 ? body.slice(equals + 1) : undefined
    const type = definitions[name]
    if (!type) throw new CliError(`Unknown option --${name}.`, 'Run with --help to see supported options.')
    if (type === 'boolean') {
      if (inline !== undefined) {
        if (!['true', 'false', '1', '0'].includes(inline)) {
          throw new CliError(`Option --${name} is a boolean and does not take the value "${inline}".`)
        }
        flags[name] = inline === 'true' || inline === '1'
      } else {
        flags[name] = true
      }
      continue
    }
    let raw = inline
    if (raw === undefined) {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new CliError(`Option --${name} requires a value.`)
      raw = next
      index += 1
    }
    if (type === 'string') {
      flags[name] = readString(name, raw)
    } else if (type === 'number') {
      const value = Number(raw)
      if (!Number.isInteger(value)) throw new CliError(`Option --${name} requires an integer, got "${raw}".`)
      flags[name] = value
    } else {
      const values = (flags[name] as string[] | undefined) ?? []
      for (const part of raw.split(',')) {
        const trimmed = part.trim()
        if (trimmed) values.push(trimmed)
      }
      flags[name] = values
    }
  }
  return { flags, positional }
}

export function stringFlag(flags: ParsedFlags['flags'], name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

export function numberFlag(flags: ParsedFlags['flags'], name: string): number | undefined {
  const value = flags[name]
  return typeof value === 'number' ? value : undefined
}

export function booleanFlag(flags: ParsedFlags['flags'], name: string): boolean {
  return flags[name] === true
}

export function listFlag(flags: ParsedFlags['flags'], name: string): string[] {
  const value = flags[name]
  return Array.isArray(value) ? value : []
}

export function unknownPositionals(command: string, positional: readonly string[]): never {
  throw new CliError(`Unexpected argument${positional.length === 1 ? '' : 's'}: ${positional.join(' ')}`, `Run "rcm ${command} --help" for usage.`)
}
