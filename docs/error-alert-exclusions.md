# Error alert exclusions

An admin can exclude a managed provider credential from error alerts
(**Provider Credentials → edit → Exclude from error alerts**). Its requests then
count toward neither the failing-credential warning and Discord alert nor the
model error-rate alerts. Metrics, routing and billing do not change.

The log consumer records each excluded log in `error_alert_excluded_log` before
it stores the log. For a mapping that served one, the error-rate check counts
`log` directly; every other mapping uses the mapping history as before.

Logs and billing never wait for this. If a log cannot be recorded within two
seconds, its id goes to a Redis hash (`error_alert_pending_logs_*`) and the log is
stored. Realtime responses and video jobs, which do not pass the log queue, always
go there. Workers record what is in it every 30 seconds and before each check. The
error-rate alerts of the admin wait, with an error in the worker's log, while an
excluded log is still to be recorded. Only if Redis fails as well does an excluded
log count.

Only workers of a release with this feature record and honour exclusions, so it
is off until `ERROR_ALERT_EXCLUSIONS_ENABLED=true` is set on the API. The API
also refuses new exclusions while it sees an older log consumer on its Redis. It
cannot see workers on another Redis, or one that is still starting.

## Turning it on

1. Apply the migration and deploy the workers with the variable unset.
2. In every region, check that all workers run this release and the old pods are
   gone: both `WORKER_ROLE=log-queue` consumers and full workers, which send the
   alerts.
3. Pin the workers so that no older version can start again.
4. Set the variable on the API and restart it.

## Rolling workers back

An older worker stores excluded requests without recording them, and alerts on
excluded credentials. Before any older worker starts:

1. Unset the variable on the API, so nothing new is excluded.
2. Turn off **Settings → Model error-rate alerts**. The setting covers both
   Discord checks. Wait for the current check to finish (they run every minute).
3. Let the log queue drain, then turn the exclusion off for every credential that
   has it. Those credentials can alert again from then on.
4. Roll the workers back.
5. Turn the alerts on again once the longest rule window has passed, at least 4
   hours for failing credentials. Older workers would otherwise judge requests
   that were excluded.

Rolling back only the API or admin needs no more than step 1. The table and
columns stay.
