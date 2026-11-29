const groups = [
  [400, 'CordisS rejected the supplied values.', [
    'invalid_groups', 'invalid_id', 'invalid_input', 'invalid_name', 'invalid_password',
    'invalid_permissions', 'invalid_subject_kind', 'invalid_username',
  ]],
  [401, 'The CordisS credential is no longer valid.', ['unauthenticated']],
  [403, 'CordisS disallows this operation.', [
    'forbidden', 'image_cleanup_disabled', 'image_not_allowed', 'image_not_approved', 'image_volume_not_allowed', 'protected_container',
    'scope_exceeds_authority', 'unmanaged_container',
  ]],
  [404, 'CordisS could not find the requested resource.', [
    'backup_not_found', 'engine_resource_not_found', 'external_source_not_found', 'group_not_found', 'key_not_found', 'subject_not_found',
  ]],
  [409, 'The action conflicts with the current resource state.', [
    'already_initialized', 'backup_conflict', 'container_name_in_use', 'docker_container_not_running', 'engine_conflict', 'group_name_exists',
    'docker_container_active', 'external_source_conflict', 'image_in_use', 'image_multiple_tags', 'image_reference_mismatch', 'image_usage_unavailable',
    'key_revoked', 'last_admin', 'subject_disabled', 'username_exists',
  ]],
  [503, 'A CordisS service needed for this action is unavailable.', [
    'authorization_unavailable', 'device_unavailable', 'nas_not_configured', 'docker_not_configured',
    'docker_host_not_configured', 'docker_vendor_identity_unconfigured', 'docker_host_status_unavailable',
    'docker_resource_limits_unavailable', 'docker_root_mismatch', 'docker_mutation_unavailable',
    'engine_operation_failed', 'engine_timeout', 'engine_unavailable', 'external_source_unavailable', 'image_pull_failed',
    'invalid_engine_response', 'task_unavailable', 'backup_maintenance', 'sftp_policy_unverified', 'sftp_policy_expired',
  ]],
  [504, 'The device operation timed out.', ['device_timeout', 'docker_preflight_timeout']],
  [507, 'Insufficient space for this operation.', ['docker_insufficient_space']],
]

const errors = new Map(groups.flatMap(([status, message, codes]) =>
  codes.map(code => [code, { status, message }])))
const upstreamStatus = new Map([
  ['engine_operation_failed', 502],
  ['engine_timeout', 504],
  ['image_pull_failed', 502],
  ['invalid_engine_response', 502],
])
const specificMessages = new Map([
  ['backup_maintenance', 'Cloud backup is paused for maintenance.'],
  ['nas_not_configured', 'The NAS device connection is not configured.'],
  ['docker_not_configured', 'The Docker connection is not configured.'],
  ['device_timeout', 'Reading device status timed out. Check the device connection and try again.'],
  ['engine_timeout', 'Reading Docker status timed out. Check the Docker connection and try again.'],
  ['docker_vendor_identity_unconfigured', 'Vendor container protection is not configured.'],
  ['docker_host_not_configured', 'The Docker disk space check is not configured.'],
  ['docker_insufficient_space', 'Docker is low on disk space. Free up space and try again.'],
  ['docker_preflight_timeout', 'Checking Docker resources timed out.'],
  ['docker_root_mismatch', 'The configured Docker root does not match the engine.'],
  ['docker_resource_limits_unavailable', 'Docker cannot enforce the required container resource limits.'],
  ['docker_host_status_unavailable', 'Docker resource status is unavailable.'],
])

export function actionFailure(error) {
  if (!(error instanceof Error)) return undefined
  const { code, status } = error
  const descriptor = errors.get(code)
  if (!descriptor || !Number.isInteger(status) ||
      (status !== descriptor.status && status !== upstreamStatus.get(code))) return undefined
  return { status: descriptor.status, error: code }
}

export function actionFailureMessage(status, code) {
  const descriptor = errors.get(code)
  return descriptor?.status === status ? specificMessages.get(code) ?? descriptor.message : undefined
}
