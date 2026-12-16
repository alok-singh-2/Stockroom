import path from 'node:path';
import { Router, Response } from 'express';
import { Queue } from 'bullmq';
import { AuthenticatedRequest } from '../../lib/auth';
import { resolveDuplicateBarcodePolicy, runDataLoad } from './idempotentLoader';
import { enqueueDataLoadJob } from './importQueue';
import { parseStrictIsoDate } from './normalizer';
import { formatReportCsv } from './reportWriter';
import {
  DataLoadJobPayload,
  DuplicateBarcodePolicy,
  ImportStoragePort,
  RowOutcome,
} from './types';

export type { AuthenticatedRequest } from '../../lib/auth';

const ALLOWED_IMPORT_ROLES = new Set(['ADMIN', 'WAREHOUSE_MANAGER']);

function authorizeImportRequest(
  req: AuthenticatedRequest,
  res: Response,
): { userId: string; companyId: string; role: string } | null {
  if (!req.auth?.companyId || !req.auth.userId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  if (!ALLOWED_IMPORT_ROLES.has(req.auth.role)) {
    res.status(403).json({ error: 'Insufficient permissions for data import' });
    return null;
  }
  return req.auth;
}

export function createDataLoaderRouter(options: {
  storage: ImportStoragePort;
  queue?: Pick<Queue<DataLoadJobPayload>, 'add'>;
  defaultFilePath: string;
  reportDir: string;
}): Router {
  const router = Router();
  const { storage, queue, defaultFilePath, reportDir } = options;

  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    const auth = authorizeImportRequest(req, res);
    if (!auth) return;

    const jobs = await storage.listJobReports(auth.companyId);
    res.json({ jobs });
  });

  router.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const auth = authorizeImportRequest(req, res);
    if (!auth) return;

    const jobId =
      typeof req.body?.jobId === 'string' && req.body.jobId.trim()
        ? req.body.jobId.trim()
        : `imp_${Date.now()}`;

    let filePath = defaultFilePath;
    if (req.body?.filePath !== undefined) {
      if (typeof req.body.filePath !== 'string' || !req.body.filePath.trim()) {
        res.status(400).json({ error: 'filePath must be a non-empty string' });
        return;
      }
      filePath = req.body.filePath.trim();
    }

    let referenceDate: string | undefined;
    if (req.body?.referenceDate !== undefined) {
      if (typeof req.body.referenceDate !== 'string') {
        res.status(400).json({ error: 'referenceDate must be an ISO YYYY-MM-DD string' });
        return;
      }
      try {
        referenceDate = parseStrictIsoDate(req.body.referenceDate);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
    }

    let duplicateBarcodePolicy: DuplicateBarcodePolicy = 'clear';
    if (req.body?.duplicateBarcodePolicy !== undefined) {
      if (typeof req.body.duplicateBarcodePolicy !== 'string') {
        res.status(400).json({
          error: 'duplicateBarcodePolicy must be "clear" or "reject"',
        });
        return;
      }
      try {
        duplicateBarcodePolicy = resolveDuplicateBarcodePolicy(req.body.duplicateBarcodePolicy);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
    }

    const effectiveReferenceDate = referenceDate ?? new Date().toISOString().slice(0, 10);

    const payload: DataLoadJobPayload = {
      jobId,
      companyId: auth.companyId,
      filePath,
      performedBy: auth.userId,
      referenceDate: effectiveReferenceDate,
      duplicateBarcodePolicy,
      reportDir,
    };

    if (queue) {
      await storage.markJobQueued?.({
        jobId,
        companyId: auth.companyId,
        fileName: path.basename(filePath),
        referenceDate: effectiveReferenceDate,
        performedBy: auth.userId,
      });
      await enqueueDataLoadJob(queue as Queue<DataLoadJobPayload>, payload);
      res.status(202).json({
        jobId,
        status: 'queued',
        statusUrl: `/api/v1/imports/${jobId}`,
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

  router.get('/:jobId', async (req: AuthenticatedRequest, res: Response) => {
    const auth = authorizeImportRequest(req, res);
    if (!auth) return;

    const jobId = String(req.params.jobId);
    const statusRecord = await storage.getJobStatus?.(auth.companyId, jobId);
    if (statusRecord) {
      res.json(statusRecord);
      return;
    }

    const report = await storage.getJobReport(auth.companyId, jobId);
    if (!report) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    res.json({
      jobId: report.summary.jobId,
      companyId: report.summary.companyId,
      status: report.summary.status ?? 'completed',
      fileName: report.summary.fileName,
      referenceDate: report.summary.referenceDate,
      errorMessage: report.summary.errorMessage ?? null,
      summary: report.summary,
    });
  });

  router.get('/:jobId/report', async (req: AuthenticatedRequest, res: Response) => {
    const auth = authorizeImportRequest(req, res);
    if (!auth) return;

    const jobId = String(req.params.jobId);
    const report = await storage.getJobReport(auth.companyId, jobId);
    if (!report) {
      const statusRecord = await storage.getJobStatus?.(auth.companyId, jobId);
      if (statusRecord && statusRecord.status !== 'completed') {
        res.status(409).json({
          error: `Import job is ${statusRecord.status}`,
          status: statusRecord.status,
          errorMessage: statusRecord.errorMessage,
        });
        return;
      }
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
    const auth = authorizeImportRequest(req, res);
    if (!auth) return;

    const jobId = String(req.params.jobId);
    const report = await storage.getJobReport(auth.companyId, jobId);
    if (!report) {
      const statusRecord = await storage.getJobStatus?.(auth.companyId, jobId);
      if (statusRecord && statusRecord.status !== 'completed') {
        res.status(409).json({
          error: `Import job is ${statusRecord.status}`,
          status: statusRecord.status,
          errorMessage: statusRecord.errorMessage,
        });
        return;
      }
      res.status(404).json({ error: 'Not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="import-report-${jobId}.csv"`,
    );
    res.send(formatReportCsv(report.rows));
  });

  return router;
}
