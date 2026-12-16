import { Router, Request, Response } from 'express';
import { Queue } from 'bullmq';
import { runDataLoad } from './idempotentLoader';
import { enqueueDataLoadJob } from './importQueue';
import { formatReportCsv } from './reportWriter';
import { DataLoadJobPayload, ImportStoragePort, RowOutcome } from './types';

export interface AuthenticatedRequest extends Request {
  auth?: {
    userId: string;
    companyId: string;
    role: string;
  };
}

function resolveCompanyId(req: AuthenticatedRequest): string | null {
  return req.auth?.companyId ?? null;
}

export function createDataLoaderRouter(options: {
  storage: ImportStoragePort;
  queue?: Queue<DataLoadJobPayload>;
  defaultFilePath: string;
  reportDir: string;
}): Router {
  const router = Router();
  const { storage, queue, defaultFilePath, reportDir } = options;

  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    const companyId = resolveCompanyId(req);
    if (!companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const jobs = await storage.listJobReports(companyId);
    res.json({ jobs });
  });

  router.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const companyId = resolveCompanyId(req);
    if (!companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const jobId =
      typeof req.body?.jobId === 'string' && req.body.jobId.trim()
        ? req.body.jobId.trim()
        : `imp_${Date.now()}`;
    const filePath =
      typeof req.body?.filePath === 'string' && req.body.filePath.trim()
        ? req.body.filePath.trim()
        : defaultFilePath;
    const referenceDate =
      typeof req.body?.referenceDate === 'string' && req.body.referenceDate.trim()
        ? req.body.referenceDate.trim()
        : undefined;

    const payload: DataLoadJobPayload = {
      jobId,
      companyId,
      filePath,
      performedBy: req.auth!.userId,
      referenceDate,
      reportDir,
    };

    if (queue) {
      await enqueueDataLoadJob(queue, payload);
      res.status(202).json({
        jobId,
        status: 'queued',
        reportUrl: `/api/v1/imports/${jobId}/report`,
      });
      return;
    }

    const result = await runDataLoad(payload, storage);
    res.status(201).json({
      jobId,
      status: 'completed',
      summary: result.report.summary,
      csvPath: result.csvPath,
      jsonPath: result.jsonPath,
    });
  });

  router.get('/:jobId/report', async (req: AuthenticatedRequest, res: Response) => {
    const companyId = resolveCompanyId(req);
    if (!companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const report = await storage.getJobReport(companyId, String(req.params.jobId));
    if (!report) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
    const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : undefined;

    let rows = report.rows;
    if (statusFilter && ['loaded', 'corrected', 'skipped'].includes(statusFilter)) {
      rows = rows.filter((r) => r.outcome === (statusFilter as RowOutcome));
    }
    if (search) {
      rows = rows.filter(
        (r) =>
          r.itemName.toLowerCase().includes(search) ||
          r.canonicalSupplier.toLowerCase().includes(search) ||
          (r.barcode ?? '').toLowerCase().includes(search),
      );
    }

    res.json({
      summary: report.summary,
      totalFiltered: rows.length,
      rows,
    });
  });

  router.get('/:jobId/report.csv', async (req: AuthenticatedRequest, res: Response) => {
    const companyId = resolveCompanyId(req);
    if (!companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const report = await storage.getJobReport(companyId, String(req.params.jobId));
    if (!report) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="import-report-${String(req.params.jobId)}.csv"`,
    );
    res.send(formatReportCsv(report.rows));
  });

  return router;
}
