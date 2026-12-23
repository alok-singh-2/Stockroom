import { Router, Request, Response } from 'express';
import {
  AuthenticatedRequest,
  signAuthToken,
  verifyPassword,
} from '../../lib/auth';
import { InventoryStorePort } from '../inventory/types';

export function createV1AuthRouter(options: {
  store: InventoryStorePort;
  authSecret: string;
}): Router {
  const router = Router();
  const { store, authSecret } = options;

  router.post('/login', async (req: Request, res: Response) => {
    const emailRaw = req.body?.email;
    const password = req.body?.password;
    const requestedCompanyId = req.body?.companyId;

    if (typeof emailRaw !== 'string' || !emailRaw.trim() || typeof password !== 'string' || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    const email = emailRaw.trim().toLowerCase();
    const accounts = await store.findAuthAccountsByEmail(email);
    const activeAccounts = accounts.filter(
      (account) => account.isActive && account.membershipActive,
    );

    if (activeAccounts.length === 0) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const matchingUser = activeAccounts[0];
    if (!verifyPassword(password, matchingUser.passwordHash)) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    let selected = activeAccounts[0];
    if (typeof requestedCompanyId === 'string' && requestedCompanyId.trim()) {
      const match = activeAccounts.find(
        (account) => account.companyId === requestedCompanyId.trim(),
      );
      if (!match) {
        res.status(403).json({ error: 'No active membership for requested company' });
        return;
      }
      selected = match;
    }

    const token = signAuthToken(
      {
        userId: selected.userId,
        companyId: selected.companyId,
        role: selected.role,
        siteIds: selected.siteIds,
      },
      authSecret,
    );

    res.json({
      token,
      user: {
        id: selected.userId,
        name: selected.name,
        email: selected.email,
        companyId: selected.companyId,
        companyName: selected.companyName,
        role: selected.role,
        siteIds: selected.siteIds,
      },
    });
  });

  router.get('/me', (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    res.json({ auth: req.auth });
  });

  return router;
}
