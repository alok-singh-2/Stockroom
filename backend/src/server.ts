
import express from "express";
import organisationRoutes from "./modules/organisation/organisation.routes";
import authRoutes from "./modules/auth/auth.routes";
import itemRoutes from "./modules/item/item.routes";
import itemVariantRoutes from "./modules/item/itemVariant.routes";
const app = express();

app.use(express.json());

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    message: "StockRoom API is running",
  });
});

// Organisation routes
app.use("/api/organisations", organisationRoutes);
app.use("/api/auth", authRoutes);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`StockRoom API running on port ${PORT}`);
});
app.use("/api/items", itemRoutes);
app.use("/api/item-variants", itemVariantRoutes);
