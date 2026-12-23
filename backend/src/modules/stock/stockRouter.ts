import { Router, Response } from 'express';
import { AuthenticatedRequest } from '../../lib/auth';
import { DomainError, InventoryStorePort } from '../inventory/types';

export function createStockRouter(options: { store: InventoryStorePort }): Router {
  const router = Router();
  const { store } = options;

  router.get('/sites', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const sites = await store.listSites(req.auth.companyId);
    res.json({ sites });
  });

  router.get('/suppliers', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const suppliers = await store.listSuppliers(req.auth.companyId);
    res.json({ suppliers });
  });

  router.get('/products', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const products = await store.searchProducts(req.auth.companyId, search);
    res.json({ products });
  });

  router.get('/stock', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const productId =
      typeof req.query.productId === 'string' && req.query.productId.trim()
        ? req.query.productId.trim()
        : undefined;
    const siteId =
      typeof req.query.siteId === 'string' && req.query.siteId.trim()
        ? req.query.siteId.trim()
        : undefined;

    try {
      const stock = await store.getStockByCompany(req.auth.companyId, {
        productId,
        siteId,
      });
      res.json({ stock });
    } catch (err) {
      if (err instanceof DomainError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });

  return router;
}
