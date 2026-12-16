import 'dotenv/config';
import path from 'node:path';
import { processDataLoadJob } from '../modules/data-loader/importWorker';
import { InMemoryImportStorage } from '../modules/data-loader/inMemoryStorage';

async function main() {
  const filePath = path.resolve(
    process.cwd(),
    process.env.IMPORT_FILE_PATH ?? '../data/GK_ITEM_EXPORT_19NOV.xlsx',
  );
  const reportDir = path.resolve(process.cwd(), process.env.IMPORT_REPORT_DIR ?? '../reports');
  const referenceDate = process.env.IMPORT_REFERENCE_DATE ?? '2026-12-15';

  const storage = new InMemoryImportStorage();

  const run1 = await processDataLoadJob(
    {
      id: 'run-1',
      data: {
        jobId: 'gk-import-run-1',
        companyId: 'greenkettle',
        filePath,
        performedBy: 'pratik.singh',
        referenceDate,
        reportDir,
      },
    },
    storage,
  );

  console.log('Run 1 Summary:', run1.report.summary);
  console.log('Run 1 DB Snapshot:', storage.getSnapshotCounts('greenkettle'));
  console.log('Run 1 CSV Report:', run1.csvPath);

  const run2 = await processDataLoadJob(
    {
      id: 'run-2',
      data: {
        jobId: 'gk-import-run-2',
        companyId: 'greenkettle',
        filePath,
        performedBy: 'pratik.singh',
        referenceDate,
        reportDir,
      },
    },
    storage,
  );

  console.log('Run 2 Summary:', run2.report.summary);
  console.log('Run 2 DB Snapshot:', storage.getSnapshotCounts('greenkettle'));
  console.log('Run 2 CSV Report:', run2.csvPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
