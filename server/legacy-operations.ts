// Keep this predicate aligned with the sqlite3 checks in deploy/update.sh and deploy/restore.sh.
export const structuralOperationsWhere =
  "kind IN ('monitors','observations','gaps') OR (kind='attention' AND json_extract(data,'$.kind')='incident') OR (kind='meta' AND id LIKE 'monitoring:%')";

export const capturedInvestigationWhere =
  "kind='workItems' AND instr(json_extract(data,'$.description'), 'Evidence at capture:') > 0 AND instr(json_extract(data,'$.description'), 'Observed status:') > 0";

export const completedCleanupWhere =
  "kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')='complete'";

export const pendingCleanupWhere =
  "kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')!='complete'";

export const legacyOperationsWhere = `(${structuralOperationsWhere}) OR ((${capturedInvestigationWhere}) AND NOT EXISTS (SELECT 1 FROM records WHERE ${completedCleanupWhere}))`;
