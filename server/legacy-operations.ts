// Keep this predicate aligned with the sqlite3 checks in deploy/update.sh and deploy/restore.sh.
export const structuralOperationsWhere =
  "kind IN ('monitors','observations','gaps') OR (kind='attention' AND json_extract(data,'$.kind')='incident') OR (kind='meta' AND id LIKE 'monitoring:%')";

export const capturedInvestigationWhere =
  "kind='workItems' AND instr(json_extract(data,'$.description'), 'Evidence at capture:') > 0 AND instr(json_extract(data,'$.description'), 'Observed status:') > 0";

const capturedSources =
  "json_each(CASE WHEN json_type(data,'$.sources')='array' THEN json_extract(data,'$.sources') ELSE '[]' END) AS source";

// Source references were the later Fix / Ask agent format. Keep these aligned with
// inventoryMonitoring and the sqlite3 gates in deploy/update.sh and restore.sh.
// New monitor sources cannot be created, so kind 'monitor' always marks legacy data.
export const capturedMonitorSourceWhere = `kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM ${capturedSources} WHERE json_extract(source.value,'$.kind')='monitor')`;

// Attention sources embed run output, which may contain these lines after removal,
// so like capturedInvestigationWhere this only applies before cleanup completes.
export const capturedAttentionEvidenceWhere = `kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM ${capturedSources} WHERE json_extract(source.value,'$.kind')='attention' AND instr(json_extract(source.value,'$.evidence'),char(10)||'Monitor ')>0 AND instr(json_extract(source.value,'$.evidence'),char(10)||'Observed status:')>0)`;

export const completedCleanupWhere =
  "kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')='complete'";

export const pendingCleanupWhere =
  "kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')!='complete'";

export const legacyOperationsWhere = `(${structuralOperationsWhere}) OR (${capturedMonitorSourceWhere}) OR (((${capturedInvestigationWhere}) OR (${capturedAttentionEvidenceWhere})) AND NOT EXISTS (SELECT 1 FROM records WHERE ${completedCleanupWhere}))`;
