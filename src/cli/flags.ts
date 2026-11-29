import { stringFlag, type FlagType, type ParsedFlags } from './args.js'
import { resolveLayout, type Layout } from './layout.js'

/** Path flags shared by every management command. Values fall back to RCM_* env vars. */
export const LAYOUT_FLAGS: Record<string, FlagType> = {
  prefix: 'string',
  etc: 'string',
  var: 'string',
  data: 'string',
  'unit-dir': 'string',
  'unit-name': 'string',
}

export function layoutFromFlags(flags: ParsedFlags['flags']): Layout {
  return resolveLayout({
    prefix: stringFlag(flags, 'prefix'),
    etc: stringFlag(flags, 'etc'),
    varRoot: stringFlag(flags, 'var'),
    data: stringFlag(flags, 'data'),
    unitDir: stringFlag(flags, 'unit-dir'),
    unitName: stringFlag(flags, 'unit-name'),
  })
}
