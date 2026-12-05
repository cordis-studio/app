// The migration fixtures seed data with the current public API, then reconstruct
// the old tables before lowering user_version. Do not use this on running data.
export function restoreLegacyPlatformKeys(db) {
  db.exec(`
    UPDATE api_keys AS old SET
      digest = central.digest, name = central.name, permissions = central.permissions,
      created_at = central.created_at, expires_at = central.expires_at,
      disabled = central.disabled, revoked_at = central.revoked_at
    FROM plugin_credentials AS central
    WHERE central.issuer = 'identity' AND central.type = 'platform-api' AND central.id = old.id;
    DROP TABLE plugin_credential_usage;
    DROP TABLE plugin_credential_types;
    DROP TABLE plugin_credential_material_key;
    DROP TABLE plugin_credentials;
  `)
}

// Some candidate schemas included session origin binding, while the released
// single-origin schema does not. Reconstruct the same legacy shape from either.
export function removeSessionOriginIfPresent(db) {
  if (db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'origin')) {
    db.exec('ALTER TABLE sessions DROP COLUMN origin')
  }
}
