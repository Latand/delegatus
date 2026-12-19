-- pipeline_evidence triggers from c38535d4, before #4553.
CREATE TRIGGER pipeline_evidence_insert AFTER INSERT ON state_rows WHEN NEW.collection IN ('pipelines','pipelines_archive') BEGIN
    UPDATE pipeline_authority_clock SET revision=revision+1 WHERE id=1;
    UPDATE pipeline_evidence_clock SET revision=revision+1 WHERE id=1; INSERT INTO pipeline_evidence_rows VALUES (NEW.collection,NEW.row_key,(SELECT revision FROM pipeline_evidence_clock WHERE id=1))
  ON CONFLICT(collection,row_key) DO UPDATE SET revision=excluded.revision; END;

CREATE TRIGGER pipeline_evidence_update AFTER UPDATE ON state_rows WHEN OLD.collection IN ('pipelines','pipelines_archive') OR NEW.collection IN ('pipelines','pipelines_archive') BEGIN
    UPDATE pipeline_authority_clock SET revision=revision+1 WHERE id=1 AND
      (OLD.collection IS NOT NEW.collection OR OLD.row_key IS NOT NEW.row_key
        OR CASE WHEN json_valid(OLD.value_json) THEN
  CASE WHEN NOT EXISTS (SELECT 1 FROM json_each(OLD.value_json)
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0)
    AND NOT EXISTS (SELECT 1 FROM json_each(OLD.value_json -> '$.delivery')
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0) THEN json_array(
      OLD.value_json -> '$.id',OLD.value_json -> '$.repoDir',OLD.value_json -> '$.worktreeDir',OLD.value_json -> '$.branch',OLD.value_json -> '$.delivery.target',OLD.value_json -> '$.delivery.active',OLD.value_json -> '$.delivery.ownerId',OLD.value_json -> '$.delivery.epoch',OLD.value_json -> '$.delivery.publish',
      json_type(OLD.value_json,'$.delivery'), json_type(OLD.value_json,'$.state'),
      CASE WHEN json_extract(OLD.value_json,'$.state') IN ('draft','provisioning','running','needs_decision','needs_review','paused','completed','closed')
        THEN json_extract(OLD.value_json,'$.state') IN ('completed','closed') END) END END IS NULL OR CASE WHEN json_valid(NEW.value_json) THEN
  CASE WHEN NOT EXISTS (SELECT 1 FROM json_each(NEW.value_json)
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0)
    AND NOT EXISTS (SELECT 1 FROM json_each(NEW.value_json -> '$.delivery')
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0) THEN json_array(
      NEW.value_json -> '$.id',NEW.value_json -> '$.repoDir',NEW.value_json -> '$.worktreeDir',NEW.value_json -> '$.branch',NEW.value_json -> '$.delivery.target',NEW.value_json -> '$.delivery.active',NEW.value_json -> '$.delivery.ownerId',NEW.value_json -> '$.delivery.epoch',NEW.value_json -> '$.delivery.publish',
      json_type(NEW.value_json,'$.delivery'), json_type(NEW.value_json,'$.state'),
      CASE WHEN json_extract(NEW.value_json,'$.state') IN ('draft','provisioning','running','needs_decision','needs_review','paused','completed','closed')
        THEN json_extract(NEW.value_json,'$.state') IN ('completed','closed') END) END END IS NULL
        OR CASE WHEN json_valid(OLD.value_json) THEN
  CASE WHEN NOT EXISTS (SELECT 1 FROM json_each(OLD.value_json)
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0)
    AND NOT EXISTS (SELECT 1 FROM json_each(OLD.value_json -> '$.delivery')
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0) THEN json_array(
      OLD.value_json -> '$.id',OLD.value_json -> '$.repoDir',OLD.value_json -> '$.worktreeDir',OLD.value_json -> '$.branch',OLD.value_json -> '$.delivery.target',OLD.value_json -> '$.delivery.active',OLD.value_json -> '$.delivery.ownerId',OLD.value_json -> '$.delivery.epoch',OLD.value_json -> '$.delivery.publish',
      json_type(OLD.value_json,'$.delivery'), json_type(OLD.value_json,'$.state'),
      CASE WHEN json_extract(OLD.value_json,'$.state') IN ('draft','provisioning','running','needs_decision','needs_review','paused','completed','closed')
        THEN json_extract(OLD.value_json,'$.state') IN ('completed','closed') END) END END IS NOT CASE WHEN json_valid(NEW.value_json) THEN
  CASE WHEN NOT EXISTS (SELECT 1 FROM json_each(NEW.value_json)
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0)
    AND NOT EXISTS (SELECT 1 FROM json_each(NEW.value_json -> '$.delivery')
  GROUP BY key HAVING count(*)>1 OR instr(fullkey,char(92))>0) THEN json_array(
      NEW.value_json -> '$.id',NEW.value_json -> '$.repoDir',NEW.value_json -> '$.worktreeDir',NEW.value_json -> '$.branch',NEW.value_json -> '$.delivery.target',NEW.value_json -> '$.delivery.active',NEW.value_json -> '$.delivery.ownerId',NEW.value_json -> '$.delivery.epoch',NEW.value_json -> '$.delivery.publish',
      json_type(NEW.value_json,'$.delivery'), json_type(NEW.value_json,'$.state'),
      CASE WHEN json_extract(NEW.value_json,'$.state') IN ('draft','provisioning','running','needs_decision','needs_review','paused','completed','closed')
        THEN json_extract(NEW.value_json,'$.state') IN ('completed','closed') END) END END);
    UPDATE pipeline_evidence_clock SET revision=revision+1 WHERE id=1; INSERT INTO pipeline_evidence_rows VALUES (OLD.collection,OLD.row_key,(SELECT revision FROM pipeline_evidence_clock WHERE id=1))
  ON CONFLICT(collection,row_key) DO UPDATE SET revision=excluded.revision; INSERT INTO pipeline_evidence_rows VALUES (NEW.collection,NEW.row_key,(SELECT revision FROM pipeline_evidence_clock WHERE id=1))
  ON CONFLICT(collection,row_key) DO UPDATE SET revision=excluded.revision; END;

CREATE TRIGGER pipeline_evidence_delete AFTER DELETE ON state_rows WHEN OLD.collection IN ('pipelines','pipelines_archive') BEGIN
    UPDATE pipeline_authority_clock SET revision=revision+1 WHERE id=1;
    UPDATE pipeline_evidence_clock SET revision=revision+1 WHERE id=1; INSERT INTO pipeline_evidence_rows VALUES (OLD.collection,OLD.row_key,(SELECT revision FROM pipeline_evidence_clock WHERE id=1))
  ON CONFLICT(collection,row_key) DO UPDATE SET revision=excluded.revision; END;
