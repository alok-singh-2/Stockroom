import "dotenv/config";
import express from "express";

import organisationRoutes from "./modules/organisation/organisation.routes";
import authRoutes from "./modules/auth/auth.routes";
import stockMovementRoutes from "./modules/stock-movements/stock-movements.routes";

const app = express();

app.use(express.json());

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    message: "StockRoom API is running",
  });
});

// API routes
app.use("/api/organisations", organisationRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/movements", stockMovementRoutes);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`StockRoom API running on port ${PORT}`);
});
