// Handler keys are stored on pipeline steps and name their queues (`step.<key>`), so the
// geoservice ones keep their Open Climate Service era values; renaming them would orphan
// saved steps and queued jobs.
export enum Handlers {
  OPEN_GEO_SERVICE_SYNC = "open-climate-service-sync",
  CLIMATE_OPENEO_CREATE = "climate-openeo-create",
  CLIMATE_OPENEO_POLL = "climate-openeo-poll",
  CLIMATE_OPENEO_DOWNLOAD = "climate-openeo-download",
  PREDICTION_TRIGGER = "prediction-trigger",
  PREDICTION_POLL = "prediction-poll",
  ALERT_REVIEW_WAIT = "alert-review-wait",
  PREDICTION_DATA_DOWNLOAD = "prediction-data-download",
  DHIS2_INSTANCE_PULL = "dhis2-instance-pull",
  DHIS2_INSTANCE_PUSH = "dhis2-instance-push",
  DHIS2_DATA_UPLOAD = "dhis2-data-upload",
  DHIS2_ANALYTICS_RUN = "dhis2-analytics-run",
  THRESHOLD_GENERATION = "threshold-generation",
  ALERT_GENERATION = "alert-generation",
  EVENT_DATA_UPLOAD = "event-data-upload",
  DHIS2_NOTIFY = "dhis2-notify",
  DHIS2_DATA_CHECK = "dhis2-data-check",
  GEOSERVICE_PIPELINE_RUN = "ocs-pipeline-run",
  GEOSERVICE_INGEST = "geoservice-ingest",
  GEOSERVICE_TABLE_SAVE = "geoservice-table-save",
  CHAP_DATASET_CREATE = "chap-dataset-create",
  CHAP_EVALUATION_CREATE = "chap-evaluation-create",
  CHAP_EVALUATION_POLL = "chap-evaluation-poll",
}
