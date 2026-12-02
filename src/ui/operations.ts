import crypto from 'node:crypto'
import type { OperationEvent, OperationState } from './types.js'

const MAX_EVENTS_PER_OPERATION = 100
const MAX_HISTORY_OPERATIONS = 20

export interface OperationStartHandle {
  operation: OperationState
  generation: number
  signal: AbortSignal
}

export type OperationListener = (operation: OperationState) => void

/**
 * Generation-tracked operation supervisor.
 * Prevents parallel starts, bounds event buffers, supports explicit cancellation,
 * and silently suppresses stale events from superseded or cancelled generations.
 */
export class OperationTracker {
  private generationCounter = 0
  private currentId: string | null = null
  private readonly operations = new Map<string, OperationState>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly listeners = new Set<OperationListener>()

  getCurrent(): OperationState | null {
    if (!this.currentId) return null
    const op = this.operations.get(this.currentId)
    return op ? this.clone(op) : null
  }

  getCurrentId(): string | null {
    const current = this.currentId ? this.operations.get(this.currentId) : null
    if (!current || current.status !== 'running') return null
    return current.id
  }

  get(id: string): OperationState | null {
    const op = this.operations.get(id)
    return op ? this.clone(op) : null
  }

  isRunning(): boolean {
    return this.getCurrentId() !== null
  }

  start(kind: string, initialStage: string, options: { cancellable?: boolean; message?: string } = {}): OperationStartHandle {
    if (this.isRunning()) {
      throw new Error('An operation is already running. Cancel or wait for it before starting another.')
    }
    this.generationCounter += 1
    const generation = this.generationCounter
    const id = `op_${generation}_${crypto.randomBytes(4).toString('hex')}`
    const now = new Date().toISOString()
    const controller = new AbortController()
    const initialEvent: OperationEvent = {
      seq: 1,
      timestamp: now,
      stage: initialStage,
      level: 'info',
      message: options.message ?? `Started ${kind}`,
    }
    const op: OperationState = {
      id,
      generation,
      kind,
      status: 'running',
      stage: initialStage,
      cancellable: options.cancellable ?? true,
      startedAt: now,
      updatedAt: now,
      events: [initialEvent],
    }

    this.operations.set(id, op)
    this.controllers.set(id, controller)
    this.currentId = id
    this.pruneHistory()
    this.notify(op)
    return { operation: this.clone(op), generation, signal: controller.signal }
  }

  recordEvent(
    id: string,
    generation: number,
    stage: string,
    message: string,
    level: 'info' | 'warn' | 'error' = 'info',
  ): boolean {
    const op = this.operations.get(id)
    if (!op || op.generation !== generation || generation !== this.generationCounter || op.status !== 'running') {
      return false
    }
    const now = new Date().toISOString()
    const lastSeq = op.events.length > 0 ? op.events[op.events.length - 1]!.seq : 0
    op.events.push({ seq: lastSeq + 1, timestamp: now, stage, level, message })
    if (op.events.length > MAX_EVENTS_PER_OPERATION) {
      op.events.splice(0, op.events.length - MAX_EVENTS_PER_OPERATION)
    }
    op.stage = stage
    op.updatedAt = now
    this.notify(op)
    return true
  }

  complete(id: string, generation: number, stage: string, message = 'Completed'): boolean {
    const op = this.operations.get(id)
    if (!op || op.generation !== generation || generation !== this.generationCounter || op.status !== 'running') {
      return false
    }
    const now = new Date().toISOString()
    const lastSeq = op.events.length > 0 ? op.events[op.events.length - 1]!.seq : 0
    op.events.push({ seq: lastSeq + 1, timestamp: now, stage, level: 'info', message })
    if (op.events.length > MAX_EVENTS_PER_OPERATION) {
      op.events.splice(0, op.events.length - MAX_EVENTS_PER_OPERATION)
    }
    op.status = 'succeeded'
    op.stage = stage
    op.cancellable = false
    op.updatedAt = now
    op.finishedAt = now
    this.controllers.delete(id)
    this.notify(op)
    return true
  }

  fail(id: string, generation: number, error: string): boolean {
    const op = this.operations.get(id)
    if (!op || op.generation !== generation || generation !== this.generationCounter || op.status !== 'running') {
      return false
    }
    const now = new Date().toISOString()
    const lastSeq = op.events.length > 0 ? op.events[op.events.length - 1]!.seq : 0
    op.events.push({ seq: lastSeq + 1, timestamp: now, stage: op.stage, level: 'error', message: error })
    if (op.events.length > MAX_EVENTS_PER_OPERATION) {
      op.events.splice(0, op.events.length - MAX_EVENTS_PER_OPERATION)
    }
    op.status = 'failed'
    op.error = error
    op.cancellable = false
    op.updatedAt = now
    op.finishedAt = now
    this.controllers.delete(id)
    this.notify(op)
    return true
  }

  cancel(id: string, reason = 'Cancelled by operator'): OperationState | null {
    const op = this.operations.get(id)
    if (!op) return null
    if (op.status !== 'running') return this.clone(op)
    if (!op.cancellable) return this.clone(op)

    const controller = this.controllers.get(id)
    this.controllers.delete(id)
    // Advance generation counter immediately so any in-flight async step for this operation is suppressed.
    this.generationCounter += 1

    const now = new Date().toISOString()
    const lastSeq = op.events.length > 0 ? op.events[op.events.length - 1]!.seq : 0
    op.events.push({ seq: lastSeq + 1, timestamp: now, stage: 'cancelled', level: 'warn', message: reason })
    if (op.events.length > MAX_EVENTS_PER_OPERATION) {
      op.events.splice(0, op.events.length - MAX_EVENTS_PER_OPERATION)
    }
    op.status = 'cancelled'
    op.stage = 'cancelled'
    op.cancellable = false
    op.updatedAt = now
    op.finishedAt = now

    controller?.abort()
    this.notify(op)
    return this.clone(op)
  }

  subscribe(listener: OperationListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  cancelAll(): void {
    for (const [id, op] of this.operations) {
      if (op.status === 'running') {
        this.cancel(id, 'Server shutting down')
      }
    }
  }

  private notify(op: OperationState): void {
    const snapshot = this.clone(op)
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private pruneHistory(): void {
    if (this.operations.size <= MAX_HISTORY_OPERATIONS) return
    for (const key of this.operations.keys()) {
      if (this.operations.size <= MAX_HISTORY_OPERATIONS) break
      if (key !== this.currentId) this.operations.delete(key)
    }
  }

  private clone(op: OperationState): OperationState {
    return {
      ...op,
      events: op.events.map((event) => ({ ...event })),
    }
  }
}
