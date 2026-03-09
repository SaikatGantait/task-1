import "dotenv/config";
import express, { Request, Response, NextFunction, RequestHandler } from "express";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const app = express();
const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET || "secret";

app.use(express.json());

// Async wrapper
const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<any>): RequestHandler =>
  (req, res, next) => fn(req, res, next).catch(next);

// Auth middleware
function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized" });
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, JWT_SECRET) as any;
    (req as any).userId = payload.userId;
    next();
  } catch {
    return res.status(401).json({ error: "Unauthorized" });
  }
}

function optionalAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    try {
      const payload = jwt.verify(header.slice(7), JWT_SECRET) as any;
      (req as any).userId = payload.userId;
    } catch {}
  }
  next();
}

// Compute status helper
function computeStatus(launch: any): string {
  const totalPurchased = launch.purchases
    ? launch.purchases.reduce((sum: number, p: any) => sum + p.amount, 0)
    : 0;
  if (totalPurchased >= launch.totalSupply) return "SOLD_OUT";
  const now = new Date();
  if (now < new Date(launch.startsAt)) return "UPCOMING";
  if (now > new Date(launch.endsAt)) return "ENDED";
  return "ACTIVE";
}

// Format launch for response
function formatLaunch(launch: any) {
  const status = computeStatus(launch);
  const { purchases, ...rest } = launch;
  return { ...rest, status };
}

// Calculate tiered cost
function calculateTieredCost(amount: number, tiers: any[], flatPrice: number): number {
  if (!tiers || tiers.length === 0) return amount * flatPrice;
  const sorted = [...tiers].sort((a, b) => a.orderIndex - b.orderIndex);
  let remaining = amount;
  let cost = 0;
  for (const tier of sorted) {
    const capacity = tier.maxAmount - tier.minAmount;
    const fill = Math.min(remaining, capacity);
    cost += fill * tier.pricePerToken;
    remaining -= fill;
    if (remaining <= 0) break;
  }
  if (remaining > 0) cost += remaining * flatPrice;
  return cost;
}

// ========== HEALTH ==========
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

// ========== AUTH ==========
app.post("/api/auth/register", wrap(async (req: Request, res: Response) => {
  const { email, password, name } = req.body;
  if (!email || !password || !name) return res.status(400).json({ error: "Missing fields" });

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) return res.status(409).json({ error: "Email already exists" });

  const hashed = await bcrypt.hash(password, 10);
  const user = await prisma.user.create({ data: { email, password: hashed, name } });
  const token = jwt.sign({ userId: user.id }, JWT_SECRET);
  res.status(201).json({ token, user: { id: user.id, email: user.email, name: user.name } });
}));

app.post("/api/auth/login", wrap(async (req: Request, res: Response) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(401).json({ error: "Invalid credentials" });

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return res.status(401).json({ error: "Invalid credentials" });

  const valid = await bcrypt.compare(password, user.password);
  if (!valid) return res.status(401).json({ error: "Invalid credentials" });

  const token = jwt.sign({ userId: user.id }, JWT_SECRET);
  res.json({ token, user: { id: user.id, email: user.email, name: user.name } });
}));

// ========== LAUNCHES ==========
app.post("/api/launches", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const { name, symbol, totalSupply, pricePerToken, startsAt, endsAt, maxPerWallet, description, tiers, vesting } = req.body;

  if (!name || !symbol || totalSupply === undefined || pricePerToken === undefined ||
      !startsAt || !endsAt || maxPerWallet === undefined)
    return res.status(400).json({ error: "Missing fields" });

  const launch = await prisma.launch.create({
    data: {
      name,
      symbol,
      totalSupply,
      pricePerToken,
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      maxPerWallet,
      description: description || "",
      creatorId: userId,
      tiers: tiers ? {
        create: tiers.map((t: any, i: number) => ({
          minAmount: t.minAmount,
          maxAmount: t.maxAmount,
          pricePerToken: t.pricePerToken,
          orderIndex: i,
        }))
      } : undefined,
      vesting: vesting ? {
        create: {
          cliffDays: vesting.cliffDays,
          vestingDays: vesting.vestingDays,
          tgePercent: vesting.tgePercent,
        }
      } : undefined,
    },
    include: { tiers: true, vesting: true, purchases: true },
  });

  res.status(201).json(formatLaunch(launch));
}));

app.get("/api/launches", optionalAuth, wrap(async (req: Request, res: Response) => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.max(1, parseInt(req.query.limit as string) || 10);
  const statusFilter = req.query.status as string | undefined;
  const skip = (page - 1) * limit;

  const launches = await prisma.launch.findMany({
    include: { tiers: true, vesting: true, purchases: true },
    orderBy: { createdAt: "desc" },
  });

  let formatted = launches.map(formatLaunch);
  if (statusFilter) {
    formatted = formatted.filter(l => l.status === statusFilter);
  }
  const total = formatted.length;
  const paged = formatted.slice(skip, skip + limit);

  res.json({ launches: paged, total, page, limit });
}));

app.get("/api/launches/:id", optionalAuth, wrap(async (req: Request, res: Response) => {
  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { tiers: true, vesting: true, purchases: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  res.json(formatLaunch(launch));
}));

app.put("/api/launches/:id", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { purchases: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const data: any = {};
  const { name, symbol, totalSupply, pricePerToken, startsAt, endsAt, maxPerWallet, description } = req.body;
  if (name !== undefined) data.name = name;
  if (symbol !== undefined) data.symbol = symbol;
  if (totalSupply !== undefined) data.totalSupply = totalSupply;
  if (pricePerToken !== undefined) data.pricePerToken = pricePerToken;
  if (startsAt !== undefined) data.startsAt = new Date(startsAt);
  if (endsAt !== undefined) data.endsAt = new Date(endsAt);
  if (maxPerWallet !== undefined) data.maxPerWallet = maxPerWallet;
  if (description !== undefined) data.description = description;

  const updated = await prisma.launch.update({
    where: { id: req.params.id },
    data,
    include: { tiers: true, vesting: true, purchases: true },
  });

  res.json(formatLaunch(updated));
}));

// ========== WHITELIST ==========
app.post("/api/launches/:id/whitelist", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const { addresses } = req.body;
  let added = 0;
  for (const addr of addresses) {
    try {
      await prisma.whitelistEntry.create({ data: { launchId: launch.id, address: addr } });
      added++;
    } catch { /* duplicate, skip */ }
  }
  const total = await prisma.whitelistEntry.count({ where: { launchId: launch.id } });
  res.json({ added, total });
}));

app.get("/api/launches/:id/whitelist", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const entries = await prisma.whitelistEntry.findMany({ where: { launchId: launch.id } });
  res.json({ addresses: entries.map(e => e.address), total: entries.length });
}));

app.delete("/api/launches/:id/whitelist/:address", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const entry = await prisma.whitelistEntry.findUnique({
    where: { launchId_address: { launchId: launch.id, address: req.params.address } },
  });
  if (!entry) return res.status(404).json({ error: "Address not found" });

  await prisma.whitelistEntry.delete({ where: { id: entry.id } });
  res.json({ removed: true });
}));

// ========== REFERRALS ==========
app.post("/api/launches/:id/referrals", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const { code, discountPercent, maxUses } = req.body;
  try {
    const referral = await prisma.referral.create({
      data: { launchId: launch.id, code, discountPercent, maxUses },
    });
    res.status(201).json({
      id: referral.id, code: referral.code, discountPercent: referral.discountPercent,
      maxUses: referral.maxUses, usedCount: referral.usedCount,
    });
  } catch {
    return res.status(409).json({ error: "Duplicate code" });
  }
}));

app.get("/api/launches/:id/referrals", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });
  if (launch.creatorId !== userId) return res.status(403).json({ error: "Forbidden" });

  const referrals = await prisma.referral.findMany({ where: { launchId: launch.id } });
  res.json({ referrals });
}));

// ========== PURCHASES ==========
app.post("/api/launches/:id/purchase", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const { walletAddress, amount, txSignature, referralCode } = req.body;

  if (!walletAddress || amount === undefined || !txSignature)
    return res.status(400).json({ error: "Missing fields" });

  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { tiers: true, purchases: true, whitelist: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  const status = computeStatus(launch);
  if (status !== "ACTIVE") return res.status(400).json({ error: `Launch is ${status}` });

  // Whitelist check
  if (launch.whitelist.length > 0) {
    const isWhitelisted = launch.whitelist.some(w => w.address === walletAddress);
    if (!isWhitelisted) return res.status(400).json({ error: "Not whitelisted" });
  }

  // Sybil: per USER, not per wallet
  const userPurchases = launch.purchases.filter(p => p.userId === userId);
  const userTotal = userPurchases.reduce((sum, p) => sum + p.amount, 0);
  if (userTotal + amount > launch.maxPerWallet)
    return res.status(400).json({ error: "Exceeds maxPerWallet" });

  // Supply check
  const totalPurchased = launch.purchases.reduce((sum, p) => sum + p.amount, 0);
  if (totalPurchased + amount > launch.totalSupply)
    return res.status(400).json({ error: "Exceeds totalSupply" });

  // Duplicate tx
  const existingTx = await prisma.purchase.findUnique({ where: { txSignature } });
  if (existingTx) return res.status(400).json({ error: "Duplicate txSignature" });

  // Calculate cost
  let totalCost = calculateTieredCost(amount, launch.tiers, launch.pricePerToken);

  // Referral discount
  let usedReferral: string | null = null;
  if (referralCode) {
    const referral = await prisma.referral.findUnique({
      where: { launchId_code: { launchId: launch.id, code: referralCode } },
    });
    if (!referral || referral.usedCount >= referral.maxUses)
      return res.status(400).json({ error: "Invalid or exhausted referral" });

    totalCost = totalCost * (1 - referral.discountPercent / 100);
    await prisma.referral.update({
      where: { id: referral.id },
      data: { usedCount: { increment: 1 } },
    });
    usedReferral = referralCode;
  }

  const purchase = await prisma.purchase.create({
    data: {
      launchId: launch.id,
      userId,
      walletAddress,
      amount,
      totalCost,
      txSignature,
      referralCode: usedReferral,
    },
  });

  res.status(201).json(purchase);
}));

app.get("/api/launches/:id/purchases", authMiddleware, wrap(async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const launch = await prisma.launch.findUnique({ where: { id: req.params.id } });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  let purchases;
  if (launch.creatorId === userId) {
    purchases = await prisma.purchase.findMany({ where: { launchId: launch.id } });
  } else {
    purchases = await prisma.purchase.findMany({ where: { launchId: launch.id, userId } });
  }
  res.json({ purchases, total: purchases.length });
}));

// ========== VESTING ==========
app.get("/api/launches/:id/vesting", optionalAuth, wrap(async (req: Request, res: Response) => {
  const walletAddress = req.query.walletAddress as string;
  if (!walletAddress) return res.status(400).json({ error: "Missing walletAddress" });

  const launch = await prisma.launch.findUnique({
    where: { id: req.params.id },
    include: { vesting: true, purchases: true },
  });
  if (!launch) return res.status(404).json({ error: "Launch not found" });

  const walletPurchases = launch.purchases.filter(p => p.walletAddress === walletAddress);
  const totalPurchased = walletPurchases.reduce((sum, p) => sum + p.amount, 0);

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

  const v = launch.vesting;
  const tgeAmount = Math.floor(totalPurchased * v.tgePercent / 100);
  const locked = totalPurchased - tgeAmount;
  const launchStart = new Date(launch.startsAt);
  const cliffEndsAt = new Date(launchStart.getTime() + v.cliffDays * 86400000);
  const vestingEndsAt = new Date(cliffEndsAt.getTime() + v.vestingDays * 86400000);
  const now = new Date();

  let vestedAmount = 0;
  if (now < cliffEndsAt) {
    vestedAmount = 0;
  } else if (now >= vestingEndsAt) {
    vestedAmount = locked;
  } else {
    const elapsed = now.getTime() - cliffEndsAt.getTime();
    const totalVesting = v.vestingDays * 86400000;
    vestedAmount = Math.floor(locked * elapsed / totalVesting);
  }

  const claimableAmount = tgeAmount + vestedAmount;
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

// Global error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(3000, () => {
  console.log("Server running on port 3000");
});
