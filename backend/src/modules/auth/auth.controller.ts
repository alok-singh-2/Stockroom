import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import prisma from "../../config/prisma";

const getSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return secret;
};

export const register = async (req: Request, res: Response) => {
  try {
    const { name, email, password, companyId, role } = req.body;

    if (!name || !email || !password || !companyId || !role) {
      return res.status(400).json({ message: "All fields are required" });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }

    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) return res.status(404).json({ message: "Company not found" });

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) return res.status(409).json({ message: "Email already registered" });

    const passwordHash = await bcrypt.hash(password, 12);

    const user = await prisma.user.create({
      data: {
        name,
        email,
        passwordHash,
        memberships: {
          create: { companyId, role },
        },
      },
      include: { memberships: { include: { company: true } } },
    });

    const token = jwt.sign({ userId: user.id }, getSecret(), { expiresIn: "7d" });

    return res.status(201).json({
      message: "Registration successful",
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        memberships: user.memberships,
      },
    });
  } catch (error) {
    console.error("Registration error:", error);
    return res.status(500).json({ message: "Registration failed" });
  }
};

export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const user = await prisma.user.findUnique({
      where: { email },
      include: { memberships: { include: { company: true } } },
    });

    if (!user || !user.isActive || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const memberships = user.memberships.filter((m) => m.isActive);
    if (memberships.length === 0) {
      return res.status(403).json({ message: "No active company membership" });
    }

    const token = jwt.sign({ userId: user.id }, getSecret(), { expiresIn: "7d" });

    return res.json({
      message: "Login successful",
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        memberships,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({ message: "Login failed" });
  }
};

export const getMe = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).userId as string;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { memberships: { include: { company: true } } },
    });

    if (!user || !user.isActive) {
      return res.status(404).json({ message: "User not found or inactive" });
    }

    return res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      memberships: user.memberships.filter((m) => m.isActive),
    });
  } catch (error) {
    console.error("Profile error:", error);
    return res.status(500).json({ message: "Could not load profile" });
  }
};

export const authenticate = (req: Request, res: Response, next: Function) => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      return res.status(401).json({ message: "Bearer token required" });
    }

    const decoded = jwt.verify(header.substring(7), getSecret()) as { userId: string };
    (req as any).userId = decoded.userId;
    next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
};
