/**
 * Safe DOM builders using document.createElement + textContent.
 * Never uses innerHTML with server or user strings.
 */

export type Child = Node | string | number | null | undefined | false

export interface ElementProps {
  className?: string
  id?: string
  type?: string
  name?: string
  value?: string
  placeholder?: string
  checked?: boolean
  disabled?: boolean
  readOnly?: boolean
  required?: boolean
  rows?: number
  htmlFor?: string
  title?: string
  role?: string
  tabIndex?: number
  autocomplete?: string
  attrs?: Record<string, string | boolean | null | undefined>
  onClick?: (e: MouseEvent) => void
  onChange?: (e: Event) => void
  onInput?: (e: Event) => void
  onSubmit?: (e: SubmitEvent) => void
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElementProps | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props) {
    if (props.className) node.className = props.className
    if (props.id) node.id = props.id
    if (props.title) node.title = props.title
    if (props.role) node.setAttribute('role', props.role)
    if (props.tabIndex !== undefined) node.tabIndex = props.tabIndex

    if (props.type && ('type' in node)) {
      ;(node as HTMLInputElement).type = props.type
    }
    if (props.name && ('name' in node)) {
      ;(node as HTMLInputElement).name = props.name
    }
    if (props.value !== undefined && ('value' in node)) {
      ;(node as HTMLInputElement).value = props.value
    }
    if (props.placeholder && ('placeholder' in node)) {
      ;(node as HTMLInputElement).placeholder = props.placeholder
    }
    if (props.checked !== undefined && ('checked' in node)) {
      ;(node as HTMLInputElement).checked = props.checked
    }
    if (props.disabled !== undefined && ('disabled' in node)) {
      ;(node as HTMLButtonElement).disabled = props.disabled
    }
    if (props.readOnly !== undefined && ('readOnly' in node)) {
      ;(node as HTMLInputElement).readOnly = props.readOnly
    }
    if (props.required !== undefined && ('required' in node)) {
      ;(node as HTMLInputElement).required = props.required
    }
    if (props.rows !== undefined && node instanceof HTMLTextAreaElement) {
      node.rows = props.rows
    }
    if (props.htmlFor && node instanceof HTMLLabelElement) {
      node.htmlFor = props.htmlFor
    }
    if (props.autocomplete && ('autocomplete' in node)) {
      node.setAttribute('autocomplete', props.autocomplete)
    }

    if (props.attrs) {
      for (const [k, v] of Object.entries(props.attrs)) {
        if (v === null || v === undefined || v === false) continue
        node.setAttribute(k, v === true ? '' : v)
      }
    }

    if (props.onClick) node.addEventListener('click', props.onClick as EventListener)
    if (props.onChange) node.addEventListener('change', props.onChange)
    if (props.onInput) node.addEventListener('input', props.onInput)
    if (props.onSubmit) node.addEventListener('submit', props.onSubmit as EventListener)
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function clear(node: Element): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild)
  }
}

export type BadgeTone = 'neutral' | 'info' | 'warn' | 'danger'

export function badge(label: string, tone: BadgeTone = 'neutral'): HTMLSpanElement {
  const cls = tone === 'neutral' ? 'badge' : `badge badge-${tone}`
  return el('span', { className: cls }, label)
}

export function noticeBox(
  tone: 'neutral' | 'info' | 'warn' | 'danger',
  title: string | null,
  body: string,
): HTMLDivElement {
  const cls = tone === 'neutral' ? 'notice' : `notice notice-${tone}`
  return el(
    'div',
    { className: cls, role: tone === 'danger' ? 'alert' : 'status' },
    title ? el('div', { className: 'notice-title' }, title) : null,
    el('div', null, body),
  )
}

export function copyButton(value: string, label = 'Copy'): HTMLButtonElement {
  const btn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-sm',
      onClick: () => {
        void copyText(value).then((ok) => {
          btn.textContent = ok ? 'Copied' : 'Copy failed'
          window.setTimeout(() => {
            btn.textContent = label
          }, 1600)
        })
      },
    },
    label,
  )
  return btn
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback below
    }
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.className = 'sr-only'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

export function codeRow(command: string, copyLabel = 'Copy'): HTMLDivElement {
  return el(
    'div',
    { className: 'code-row' },
    el('code', null, command),
    copyButton(command, copyLabel),
  )
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function emptyBox(title: string, message: string, action?: Node | null): HTMLDivElement {
  return el(
    'div',
    { className: 'empty-box' },
    el('h2', { className: 'section-title' }, title),
    el('p', null, message),
    action ?? null,
  )
}
