
import express from "express";
import organisationRoutes from "./modules/organisation/organisation.routes";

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

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`StockRoom API running on port ${PORT}`);
});
