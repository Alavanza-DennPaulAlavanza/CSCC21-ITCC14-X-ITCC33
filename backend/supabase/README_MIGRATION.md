# ACS v4.2 database instructions

Already on healthy v4.1? Run **10_v4_2_dry_run.sql**, then only if successful **11_v4_2_staff_cancellation_patch.sql**, then **08_verify_five_table_contract.sql**. Do not rerun 00 or 06. The incremental patch only replaces the cancellation and contract-health functions and reapplies their restricted grants. It does not change the tables, constraints, policies, or business rows.

Fresh database matching the audited pre-v4.1 schema only: run 00 dry-run, 06 coordinated migration, 08 verification, then 10, 11, 08 again. 09 is the historical v4.1 smoke test and remains rollback-only. 07 optional catalog rates require business approval. Never run destructive or obsolete older migrations. See `../../START_HERE.md`.
