import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

const app = express();
app.use(express.json());

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-for-contest";

// ─── Async wrapper ────────────────────────────────────────────

function wrap(fn: (req: any, res: Response, next: NextFunction) => Promise<any>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

// ─── Auth Middleware ───────────────────────────────────────────

interface AuthRequest extends Request {
  userId?: string;
}

function authMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid token" });
  }
  try {
    const decoded = jwt.verify(header.split(" ")[1], JWT_SECRET) as { userId: string };
    req.userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

// ─── Optional Auth Middleware ─────────────────────────────────

function optionalAuth(req: AuthRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    try {
      const decoded = jwt.verify(header.split(" ")[1], JWT_SECRET) as { userId: string };
      req.userId = decoded.userId;
    } catch {
      // ignore invalid token for optional auth
    }
  }
  next();
}

// ─── Computed Status Helper ───────────────────────────────────

async function computeStatus(launch: { id: string; totalSupply: number; startsAt: Date; endsAt: Date }): Promise<string> {
  const totalPurchased = await prisma.purchase.aggregate({
    where: { launchId: launch.id },
    _sum: { amount: true },
  });
  const purchased = totalPurchased._sum.amount || 0;
  if (purchased >= launch.totalSupply) return "SOLD_OUT";
  const now = new Date();
  if (now < new Date(launch.startsAt)) return "UPCOMING";
  if (now > new Date(launch.endsAt)) return "ENDED";
  return "ACTIVE";
}

async function launchWithStatus(launch: any) {
  const status = await computeStatus(launch);
  return { ...launch, status };
}

// ─── Health Check ─────────────────────────────────────────────

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

// ─── Auth Routes ──────────────────────────────────────────────

app.post("/api/auth/register", wrap(async (req: Request, res: Response) => {
  const { email, password, name } = req.body;
  if (!email || !password || !name) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return res.status(409).json({ error: "Email already registered" });
  }
  const hashed = await bcrypt.hash(password, 10);
  const user = await prisma.user.create({ data: { email, password: hashed, name } });
  const token = jwt.sign({ userId: user.id }, JWT_SECRET);
  res.status(201).json({ token, user: { id: user.id, email: user.email, name: user.name } });
}));

app.post("/api/auth/login", wrap(async (req: Request, res: Response) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const token = jwt.sign({ userId: user.id }, JWT_SECRET);
  res.json({ token, user: { id: user.id, email: user.email, name: user.name } });
}));

// ─── Launch Routes ────────────────────────────────────────────

app.post("/api/launches", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const { name, symbol, totalSupply, pricePerToken, startsAt, endsAt, maxPerWallet, description, tiers, vesting } = req.body;
  if (!name || !symbol || totalSupply == null || pricePerToken == null || !startsAt || !endsAt || maxPerWallet == null) {
    return res.status(400).json({ error: "Missing required fields" });
  }
  const launch = await prisma.launch.create({
    data: {
      name,
      symbol,
      totalSupply,
      pricePerToken,
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      maxPerWallet,
      description: description != null ? description : null,
      creatorId: req.userId!,
      tiers: tiers && tiers.length > 0
        ? {
            create: tiers.map((t: any, i: number) => ({
              minAmount: t.minAmount,
              maxAmount: t.maxAmount,
              pricePerToken: t.pricePerToken,
              orderIndex: i,
            })),
          }
        : undefined,
      vesting: vesting
        ? {
            create: {
              cliffDays: vesting.cliffDays,
              vestingDays: vesting.vestingDays,
              tgePercent: vesting.tgePercent,
            },
          }
        : undefined,
    },
    include: { tiers: { orderBy: { orderIndex: "asc" } }, vesting: true },
  });
  const result = await launchWithStatus(launch);
  res.status(201).json(result);
}));

app.get("/api/launches", wrap(async (req: Request, res: Response) => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.max(1, parseInt(req.query.limit as string) || 10);
  const statusFilter = req.query.status as string | undefined;
  const skip = (page - 1) * limit;

  const allLaunches = await prisma.launch.findMany({
    include: { tiers: { orderBy: { orderIndex: "asc" } }, vesting: true },
    orderBy: { createdAt: "desc" },
  });

  const withStatus = await Promise.all(allLaunches.map(launchWithStatus));
  const filtered = statusFilter ? withStatus.filter((l) => l.status === statusFilter) : withStatus;
  const total = filtered.length;
  const launches = filtered.slice(skip, skip + limit);

  res.json({ launches, total, page, limit });
}));

app.get("/api/launches/:id", wrap(async (req: Request, res: Response) => {
  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { tiers: { orderBy: { orderIndex: "asc" } }, vesting: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  res.json(await launchWithStatus(launch));
}));

app.put("/api/launches/:id", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const data: any = {};
  const fields = ["name", "symbol", "totalSupply", "pricePerToken", "maxPerWallet", "description"];
  for (const f of fields) {
    if (req.body[f] !== undefined) data[f] = req.body[f];
  }
  if (req.body.startsAt !== undefined) data.startsAt = new Date(req.body.startsAt);
  if (req.body.endsAt !== undefined) data.endsAt = new Date(req.body.endsAt);

  const updated = await prisma.launch.update({
    where: { id: req.params.id },
    data,
    include: { tiers: { orderBy: { orderIndex: "asc" } }, vesting: true },
  });
  res.json(await launchWithStatus(updated));
}));

// ─── Whitelist Routes ─────────────────────────────────────────

app.post("/api/launches/:id/whitelist", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const { addresses } = req.body;
  if (!addresses || !Array.isArray(addresses)) {
    return res.status(400).json({ error: "addresses required" });
  }

  let added = 0;
  for (const address of addresses) {
    try {
      await prisma.whitelistEntry.create({ data: { launchId: launch.id, address } });
      added++;
    } catch {
      // duplicate, skip
    }
  }
  const total = await prisma.whitelistEntry.count({ where: { launchId: launch.id } });
  res.json({ added, total });
}));

app.get("/api/launches/:id/whitelist", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const entries = await prisma.whitelistEntry.findMany({ where: { launchId: launch.id } });
  res.json({ addresses: entries.map((e) => e.address), total: entries.length });
}));

app.delete("/api/launches/:id/whitelist/:address", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const entry = await prisma.whitelistEntry.findUnique({
    where: { launchId_address: { launchId: launch.id, address: req.params.address } },
  });
  if (!entry) return res.status(404).json({ error: "Address not found" });

  await prisma.whitelistEntry.delete({ where: { id: entry.id } });
  res.json({ removed: true });
}));

// ─── Referral Routes ──────────────────────────────────────────

app.post("/api/launches/:id/referrals", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const { code, discountPercent, maxUses } = req.body;
  if (!code || discountPercent == null || maxUses == null) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  const existing = await prisma.referral.findUnique({
    where: { launchId_code: { launchId: launch.id, code } },
  });
  if (existing) return res.status(409).json({ error: "Duplicate referral code" });

  const referral = await prisma.referral.create({
    data: { launchId: launch.id, code, discountPercent, maxUses },
  });
  res.status(201).json({
    id: referral.id,
    code: referral.code,
    discountPercent: referral.discountPercent,
    maxUses: referral.maxUses,
    usedCount: referral.usedCount,
  });
}));

app.get("/api/launches/:id/referrals", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

  const referrals = await prisma.referral.findMany({ where: { launchId: launch.id } });
  res.json(referrals);
}));

// ─── Purchase Routes ──────────────────────────────────────────

function calculateTieredCost(amount: number, tiers: { minAmount: number; maxAmount: number; pricePerToken: number }[], flatPrice: number): number {
  let remaining = amount;
  let cost = 0;

  for (const tier of tiers) {
    if (remaining <= 0) break;
    const tierCapacity = tier.maxAmount - tier.minAmount;
    const fillAmount = Math.min(remaining, tierCapacity);
    cost += fillAmount * tier.pricePerToken;
    remaining -= fillAmount;
  }

  if (remaining > 0) {
    cost += remaining * flatPrice;
  }

  return cost;
}

app.post("/api/launches/:id/purchase", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const { walletAddress, amount, txSignature, referralCode } = req.body;
  if (!walletAddress || amount == null || !txSignature) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { tiers: { orderBy: { orderIndex: "asc" } }, vesting: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  // Check status
  const status = await computeStatus(launch);
  if (status !== "ACTIVE") {
    return res.status(400).json({ error: `Launch is ${status}` });
  }

  // Check whitelist
  const whitelistCount = await prisma.whitelistEntry.count({ where: { launchId: launch.id } });
  if (whitelistCount > 0) {
    const whitelisted = await prisma.whitelistEntry.findUnique({
      where: { launchId_address: { launchId: launch.id, address: walletAddress } },
    });
    if (!whitelisted) {
      return res.status(400).json({ error: "Wallet not whitelisted" });
    }
  }

  // Sybil protection: per user across all wallets
  const userPurchases = await prisma.purchase.aggregate({
    where: { launchId: launch.id, userId: req.userId! },
    _sum: { amount: true },
  });
  const userTotal = (userPurchases._sum.amount || 0) + amount;
  if (userTotal > launch.maxPerWallet) {
    return res.status(400).json({ error: "Exceeds maxPerWallet" });
  }

  // Check total supply
  const totalPurchased = await prisma.purchase.aggregate({
    where: { launchId: launch.id },
    _sum: { amount: true },
  });
  if (((totalPurchased._sum.amount || 0) + amount) > launch.totalSupply) {
    return res.status(400).json({ error: "Exceeds totalSupply" });
  }

  // Duplicate tx check
  const existingTx = await prisma.purchase.findUnique({ where: { txSignature } });
  if (existingTx) {
    return res.status(400).json({ error: "Duplicate txSignature" });
  }

  // Calculate cost
  let totalCost: number;
  if (launch.tiers.length > 0) {
    totalCost = calculateTieredCost(amount, launch.tiers, launch.pricePerToken);
  } else {
    totalCost = amount * launch.pricePerToken;
  }

  // Referral discount
  if (referralCode) {
    const referral = await prisma.referral.findUnique({
      where: { launchId_code: { launchId: launch.id, code: referralCode } },
    });
    if (!referral) {
      return res.status(400).json({ error: "Invalid referral code" });
    }
    if (referral.usedCount >= referral.maxUses) {
      return res.status(400).json({ error: "Referral code exhausted" });
    }
    totalCost = totalCost * (1 - referral.discountPercent / 100);
    await prisma.referral.update({
      where: { id: referral.id },
      data: { usedCount: { increment: 1 } },
    });
  }

  const purchase = await prisma.purchase.create({
    data: {
      launchId: launch.id,
      userId: req.userId!,
      walletAddress,
      amount,
      totalCost,
      txSignature,
      referralCode: referralCode || null,
    },
  });

  res.status(201).json(purchase);
}));

app.get("/api/launches/:id/purchases", authMiddleware, wrap(async (req: AuthRequest, res: Response) => {
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  let purchases;
  if (launch.creatorId === req.userId) {
    purchases = await prisma.purchase.findMany({ where: { launchId: launch.id } });
  } else {
    purchases = await prisma.purchase.findMany({
      where: { launchId: launch.id, userId: req.userId! },
    });
  }

  res.json({ purchases, total: purchases.length });
}));

// ─── Vesting Route ────────────────────────────────────────────

app.get("/api/launches/:id/vesting", wrap(async (req: Request, res: Response) => {
  const { walletAddress } = req.query;
  if (!walletAddress) {
    return res.status(400).json({ error: "Missing walletAddress" });
  }

  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { vesting: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  const purchases = await prisma.purchase.aggregate({
    where: { launchId: launch.id, walletAddress: walletAddress as string },
    _sum: { amount: true },
  });
  const totalPurchased = purchases._sum.amount || 0;

  if (!launch.vesting) {
    return res.json({
      totalPurchased,
      tgeAmount: totalPurchased,
      cliffEndsAt: null,
      vestedAmount: totalPurchased,
      lockedAmount: 0,
      claimableAmount: totalPurchased,
    });
  }

  const { cliffDays, vestingDays, tgePercent } = launch.vesting;
  const tgeAmount = Math.floor(totalPurchased * tgePercent / 100);
  const lockedTotal = totalPurchased - tgeAmount;

  const launchEnd = new Date(launch.endsAt);
  const cliffEndsAt = new Date(launchEnd.getTime() + cliffDays * 24 * 60 * 60 * 1000);

  const now = new Date();
  let vestedAmount: number;
  let claimableAmount: number;

  if (now < cliffEndsAt) {
    vestedAmount = 0;
    claimableAmount = tgeAmount;
  } else {
    const vestingEndDate = new Date(cliffEndsAt.getTime() + vestingDays * 24 * 60 * 60 * 1000);
    if (now >= vestingEndDate) {
      vestedAmount = lockedTotal;
    } else {
      const elapsed = (now.getTime() - cliffEndsAt.getTime()) / (24 * 60 * 60 * 1000);
      vestedAmount = Math.floor(lockedTotal * elapsed / vestingDays);
    }
    claimableAmount = tgeAmount + vestedAmount;
  }

  const lockedAmount = totalPurchased - claimableAmount;

  res.json({
    totalPurchased,
    tgeAmount,
    cliffEndsAt: cliffEndsAt.toISOString(),
    vestedAmount,
    lockedAmount,
    claimableAmount,
  });
}));

// ─── Error Handler ────────────────────────────────────────────

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(3000, () => {
  console.log("Server running on port 3000");
});
