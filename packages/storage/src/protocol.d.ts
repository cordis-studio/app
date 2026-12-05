import type { Readable } from 'node:stream'

export const storageProtocolVersion: '1.0.0'
export const taskProtocolVersion: '1.0.0'

export type IdentityKind = 'user' | 'service'
export type Namespace = `${IdentityKind | 'plugin'}:${string}`
export type StorageCapability = 'storage:read' | 'storage:write' | 'storage:delete' | 'storage:quota'
export type TaskCapability = 'tasks:start' | 'tasks:read' | 'tasks:cancel'
export type ScopedCapability = `${StorageCapability | TaskCapability}:${Namespace}`
export type Permissions = readonly string[] | ReadonlySet<string>

export interface Principal {
  readonly id: string
  readonly kind: IdentityKind
  readonly permissions: Permissions
  readonly plugin?: { readonly id: string; readonly permissions: Permissions }
}

export interface StorageEntry {
  id: string
  parentId: string | null
  name: string
  kind: 'file' | 'directory'
  size: number
  createdAt: string
  updatedAt: string
}

/** An in-process receipt binding a range read to the same file revision. */
export type StorageReadVersion = object
export interface StorageReadOptions {
  includeVersion?: boolean
  range?: { start: number; end: number }
  version?: StorageReadVersion
}
export interface StorageReadResult {
  entry: StorageEntry
  stream: Readable
  version?: StorageReadVersion
  range?: { start: number; end: number }
}

export interface StorageQuota {
  usedBytes: number
  reservedBytes: number
  limitBytes: number | null
}

export interface Upload {
  body: Readable | AsyncIterable<Uint8Array | string>
  /** Omit when the length is unknown; quota is reserved as bytes arrive. */
  size?: number
  signal?: AbortSignal
}

export interface EntryLocation {
  parentId?: string | null
  name?: string
}

export interface EntryTransfer {
  ids: readonly string[]
  parentId: string | null
  mode: 'copy' | 'move'
  signal?: AbortSignal
}

export interface TransferSnapshot {
  /** Opaque token valid for up to one hour while the source stays unchanged. */
  snapshot: string
  entry: StorageEntry
  /** Present on the guarded HTTP route when additional permissions are bound. */
  authorization?: 'locked-v1'
}

export interface PermanentDeleteSnapshot {
  /** Opaque token bound to the selected trees until they change, expire, or are cancelled. */
  snapshot: string
  entries: StorageEntry[]
}

export interface TransferSnapshotOptions {
  signal?: AbortSignal
  /** Trusted background job owns this lease and must abort it when it ends. */
  leaseSignal?: AbortSignal
  refreshPrincipal(): Principal | null | Promise<Principal | null>
  /** Up to 16 unique, exact identity permissions, already held by the caller. */
  requiredPermissions?: readonly string[]
}

export interface TransferCommitOptions {
  signal?: AbortSignal
  /** Trusted host guard: keep the destination object at this exact version through trash publication. */
  requiredObject?: { namespace: `plugin:${string}`; id: string; version: string }
  refreshPrincipal(): Principal | null | Promise<Principal | null>
  /**
   * Trusted host adapter for guarded transfers: after asynchronous request
   * checks, hold the identity database's cross-process write lock while
   * synchronously refreshing the original session or scoped API key and invoking useCurrent.
   * The callback includes the final permission checks and inventory rename.
   * A guarded transfer fails closed when this adapter is absent. Transfers
   * prepared without additional permissions retain their existing behavior.
   */
  withCurrentPrincipal?(useCurrent: (principal: Principal | null) => void): void | Promise<void>
}

/** An unguarded call is for a trusted in-process caller that owns identity validation. */
export type TrashPurgeOptions =
  | { signal?: AbortSignal; refreshPrincipal?: never; withCurrentPrincipal?: never }
  | (TransferCommitOptions & { withCurrentPrincipal(useCurrent: (principal: Principal | null) => void): void | Promise<void> })

export interface TrashEntry {
  id: string
  name: string
  kind: 'file' | 'directory'
  size: number
  originalParentId: string | null
  originalPath: string[]
  deletedAt: string
}

export interface EmptyTrashPage {
  count: number
  entries: TrashEntry[]
  nextOffset: number | null
}

export interface EmptyTrashSnapshot extends EmptyTrashPage {
  /** Opaque token for the entire unfiltered trash snapshot, valid for at most one hour. */
  snapshot: string
}

export interface TreeUpload {
  parentId?: string | null
  name: string
  items: readonly (
    ({ kind: 'directory' } | { kind: 'file'; bytes: Uint8Array }) & { path: readonly string[]; updatedAt?: string }
  )[]
  signal?: AbortSignal
  onProgress?(completed: number, total: number): Promise<void>
}

export interface TreeStreamUpload {
  parentId?: string | null
  name: string
  items: AsyncIterable<(
    { kind: 'directory' } | { kind: 'file'; size: number; body: Readable | AsyncIterable<Uint8Array | string> }
  ) & { path: readonly string[]; updatedAt?: string }>
  signal?: AbortSignal
  onProgress?(completed: number, total?: number): Promise<void>
}

export interface StorageService {
  entry(principal: Principal, namespace: Namespace, id: string): Promise<StorageEntry>
  list(principal: Principal, namespace: Namespace, input?: Pick<EntryLocation, 'parentId'>): Promise<StorageEntry[]>
  mkdir(principal: Principal, namespace: Namespace, input: EntryLocation & { name: string }): Promise<StorageEntry>
  read(principal: Principal, namespace: Namespace, id: string, options?: StorageReadOptions): Promise<StorageReadResult>
  write(principal: Principal, namespace: Namespace, input: Upload & EntryLocation & { name: string }): Promise<StorageEntry>
  writeTree(principal: Principal, namespace: `user:${string}`, input: TreeUpload): Promise<StorageEntry>
  writeTreeStream(principal: Principal, namespace: `user:${string}`, input: TreeStreamUpload): Promise<StorageEntry>
  replace(principal: Principal, namespace: Namespace, id: string, input: Upload): Promise<StorageEntry>
  move(principal: Principal, namespace: Namespace, id: string, input: EntryLocation): Promise<StorageEntry>
  transfer(principal: Principal, namespace: `user:${string}`, input: EntryTransfer): Promise<StorageEntry[]>
  createTransferSnapshot(principal: Principal, namespace: `user:${string}`, id: string,
    options: TransferSnapshotOptions): Promise<TransferSnapshot>
  /** Use after verifying the destination. Retry with the same token to recover the matching trash receipt. */
  trashTransferSnapshot(principal: Principal, namespace: `user:${string}`, id: string,
    snapshot: string, options: TransferCommitOptions): Promise<TrashEntry>
  preparePermanentDelete(principal: Principal, namespace: `user:${string}`, ids: readonly string[],
    options: TransferCommitOptions): Promise<PermanentDeleteSnapshot>
  /** Fails closed unless withCurrentPrincipal can lock and revalidate the session during publication. */
  commitPermanentDelete(principal: Principal, namespace: `user:${string}`, snapshot: string,
    options: TransferCommitOptions): Promise<{ deleted: number }>
  cancelPermanentDelete(principal: Principal, namespace: `user:${string}`, snapshot: string,
    options: TransferCommitOptions): Promise<{ ok: true }>
  remove(principal: Principal, namespace: Namespace, id: string): Promise<void>
  listTrash(principal: Principal, namespace: `user:${string}`): Promise<TrashEntry[]>
  moveToTrash(principal: Principal, namespace: `user:${string}`, id: string, input?: { signal?: AbortSignal }): Promise<TrashEntry>
  moveManyToTrash(principal: Principal, namespace: `user:${string}`, ids: readonly string[],
    input?: { signal?: AbortSignal }): Promise<TrashEntry[]>
  restoreTrash(principal: Principal, namespace: `user:${string}`, id: string,
    input?: { name?: string; signal?: AbortSignal }): Promise<{ entry: StorageEntry; restoredToRoot: boolean }>
  restoreManyFromTrash(principal: Principal, namespace: `user:${string}`, ids: readonly string[],
    input?: { signal?: AbortSignal }): Promise<{ entry: StorageEntry; restoredToRoot: boolean }[]>
  purgeTrash(principal: Principal, namespace: `user:${string}`, id: string, input?: TrashPurgeOptions): Promise<void>
  prepareEmptyTrash(principal: Principal, namespace: `user:${string}`, options: TransferCommitOptions): Promise<EmptyTrashSnapshot>
  pageEmptyTrash(principal: Principal, namespace: `user:${string}`, snapshot: string, offset: number,
    options: TransferCommitOptions): Promise<EmptyTrashPage>
  /** A locked current principal with read and delete permissions is required at publication. */
  commitEmptyTrash(principal: Principal, namespace: `user:${string}`, snapshot: string,
    options: TransferCommitOptions): Promise<{ deleted: number }>
  cancelEmptyTrash(principal: Principal, namespace: `user:${string}`, snapshot: string,
    options: TransferCommitOptions): Promise<{ ok: true }>
  quota(principal: Principal, namespace: Namespace): Promise<StorageQuota>
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type TaskProgress = { phase: string; completed?: number; total?: number } |
  { phase?: string; completed: number; total?: number }
export type TaskStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface TaskSnapshot {
  id: string
  namespace: Namespace
  owner: Pick<Principal, 'kind' | 'id'>
  type: string
  label?: string
  status: TaskStatus
  createdAt: string
  updatedAt: string
  progress?: TaskProgress
  result?: JsonValue
  error?: { code: 'task_failed' | 'task_interrupted' | 'invalid_result' | 'task_outcome_uncertain' |
    'task_insufficient_space' | 'task_timed_out' | 'task_configuration_invalid' |
    'task_limits_unavailable' | 'task_dependency_unavailable' }
}

export type TaskRunner = (context: {
  signal: AbortSignal
  reportProgress(progress: TaskProgress): Promise<TaskSnapshot>
}) => JsonValue | void | Promise<JsonValue | void>

export interface TaskService {
  start(principal: Principal, input: { kind: string; label?: string; run: TaskRunner; signal?: AbortSignal }): Promise<string>
  start(principal: Principal, namespace: Namespace, input: { type: string; label?: string }, worker: TaskRunner,
    lifecycle?: { signal?: AbortSignal }): Promise<TaskSnapshot>
  get(principal: Principal, id: string): Promise<TaskSnapshot>
  get(principal: Principal, namespace: Namespace, id: string): Promise<TaskSnapshot>
  list(principal: Principal, namespace: Namespace): Promise<TaskSnapshot[]>
  cancel(principal: Principal, namespace: Namespace, id: string): Promise<TaskSnapshot>
}

export interface ObjectTransaction {
  get(id: string): Promise<{ version: string; data: Uint8Array } | null>
  begin(): Promise<string>
  stage(input: { transaction: string; id: string; data: Uint8Array }): Promise<void>
  /** New providers can stage a batch of removals. The objects remain readable until commit. */
  stageRemove?(input: { transaction: string; remove: string[] }): Promise<void>
  commit(input: { transaction: string; id: string; expected: string | null; data: Uint8Array;
    remove?: string[] }): Promise<string>
  abort(transaction: string): Promise<void>
}

export interface VaultStorageProvider {
  readonly version: 1
  open(input: { ownerId: string; principal?: Principal; signal?: AbortSignal }): Promise<ObjectTransaction>
}
