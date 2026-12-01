import path from 'node:path'
import type { ExecBackend, ServerConfig } from '../config.js'

export type RuntimeProviderId = 'native' | 'pi' | 'dsh' | 'codex'
export type RuntimeToolMode = 'compatible' | 'native'

export interface RuntimeProbe {
  id: RuntimeProviderId
  available: boolean
  status: 'ready' | 'experimental' | 'unavailable'
  version: string | null
  installPath: string | null
  packageName?: string | null
  supportedModes: RuntimeToolMode[]
  isolationModes: Array<'sandbox' | 'full-access' | 'development'>
  reason?: string
  warnings: string[]
}

export interface AuthorizedWorkspaceContext {
  principal?: string
  workspaceId: string
  checkoutDir: string
  readOnly: boolean
}

export interface RuntimeToolDefinition {
  name: string
  title: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
  sourceProvider: RuntimeProviderId
  sourceVersion: string
}

export interface RuntimeToolCall {
  name: string
  arguments: Record<string, unknown>
}

export type RuntimeContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface RuntimeResult {
  content: RuntimeContentBlock[]
  isError?: boolean
}

export interface RuntimeHandle {
  readonly providerId: RuntimeProviderId
  readonly workspaceId: string
  readonly checkoutDir: string
  readonly readOnly: boolean
}

export interface RuntimeProvider {
  readonly id: RuntimeProviderId
  probe(): Promise<RuntimeProbe>
  describeTools(mode: RuntimeToolMode): Promise<RuntimeToolDefinition[]>
  openWorkspace(ctx: AuthorizedWorkspaceContext): Promise<RuntimeHandle>
  call(handle: RuntimeHandle, call: RuntimeToolCall, signal?: AbortSignal): Promise<RuntimeResult>
  close(handle: RuntimeHandle): Promise<void>
  shutdown?(): Promise<void>
}

export interface RuntimeMatrixEvaluation {
  allowed: boolean
  reason?: string
  effectiveIsolation: 'sandbox' | 'full-access' | 'development' | 'disabled'
}

export function evaluateRuntimeMatrix(input: {
  runtimeProvider: RuntimeProviderId
  runtimeToolMode: RuntimeToolMode
  runtimeInstallPath: string
  deploymentProfile: ServerConfig['deploymentProfile']
  execBackend: ExecBackend
  allowUnsandboxedExec: boolean
}): RuntimeMatrixEvaluation {
  const effectiveIsolation: RuntimeMatrixEvaluation['effectiveIsolation'] =
    input.deploymentProfile === 'preview'
      ? 'disabled'
      : input.deploymentProfile === 'development'
        ? 'development'
        : input.execBackend === 'sandbox'
          ? 'sandbox'
          : 'full-access'

  if (input.runtimeProvider === 'native') {
    return { allowed: true, effectiveIsolation }
  }

  if (input.deploymentProfile === 'preview') {
    return {
      allowed: false,
      effectiveIsolation,
      reason: `Runtime provider "${input.runtimeProvider}" is not supported in preview profile (use native).`,
    }
  }

  if (input.runtimeProvider === 'pi') {
    if (input.runtimeToolMode !== 'native') {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Pi provider MVP supports RUNTIME_TOOL_MODE=native only; compatible mode is not claimed because Pi edit semantics differ from atomic batch_edit.',
      }
    }
    if (!input.runtimeInstallPath || !path.isAbsolute(input.runtimeInstallPath)) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Pi provider requires an administrator-selected absolute RUNTIME_INSTALL_PATH.',
      }
    }
    if (input.deploymentProfile === 'isolated' && input.execBackend === 'sandbox') {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Pi provider in isolated sandbox mode is rejected until Pi sandbox integration is verified; use explicit full-access (EXEC_BACKEND=local + ALLOW_UNSANDBOXED_EXEC=1) or development.',
      }
    }
    if (input.deploymentProfile === 'isolated' && !input.allowUnsandboxedExec) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Pi provider in isolated profile requires explicit full-access (EXEC_BACKEND=local + ALLOW_UNSANDBOXED_EXEC=1).',
      }
    }
    return { allowed: true, effectiveIsolation }
  }

  if (input.runtimeProvider === 'codex') {
    if (input.runtimeToolMode !== 'native') {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Codex app-server adapter supports RUNTIME_TOOL_MODE=native only (exec_command / write_stdin projection alongside RCM file tools).',
      }
    }
    if (!input.runtimeInstallPath || !path.isAbsolute(input.runtimeInstallPath)) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Codex provider requires an administrator-selected absolute RUNTIME_INSTALL_PATH.',
      }
    }
    if (input.deploymentProfile === 'isolated' && input.execBackend === 'sandbox') {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Codex app-server inside bubblewrap sandbox is not yet verified (nested sandbox check required); use development or explicit full-access.',
      }
    }
    if (input.deploymentProfile === 'isolated' && !input.allowUnsandboxedExec) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'Codex provider in isolated profile requires explicit full-access (EXEC_BACKEND=local + ALLOW_UNSANDBOXED_EXEC=1) until sandboxed app-server is verified.',
      }
    }
    return { allowed: true, effectiveIsolation }
  }

  if (input.runtimeProvider === 'dsh') {
    if (input.runtimeToolMode !== 'native') {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'DSH coding bridge supports RUNTIME_TOOL_MODE=native only.',
      }
    }
    if (!input.runtimeInstallPath || !path.isAbsolute(input.runtimeInstallPath)) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'DSH coding bridge requires an administrator-selected absolute RUNTIME_INSTALL_PATH.',
      }
    }
    if (input.execBackend !== 'local' || (input.deploymentProfile === 'isolated' && !input.allowUnsandboxedExec)) {
      return {
        allowed: false,
        effectiveIsolation,
        reason: 'DSH coding bridge requires the local backend: development or explicit full access (EXEC_BACKEND=local + ALLOW_UNSANDBOXED_EXEC=1). Sandboxed DSH is not supported.',
      }
    }
    return { allowed: true, effectiveIsolation }
  }

  return {
    allowed: false,
    effectiveIsolation,
    reason: `Unknown runtime provider "${String(input.runtimeProvider)}".`,
  }
}
