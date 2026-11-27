require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const ADMIN_SECRET = process.env.ADMIN_SECRET || "parrot_admin_2026";
const DEFAULT_INITIAL_COINS = Number(process.env.DEFAULT_INITIAL_COINS || 500);

// 允许 macOS WKWebView (file:// 或 null origin) 及任意前端跨域访问
app.use(cors({
    origin: "*",
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-admin-secret"]
}));
app.use(express.json());

// ==================== MongoDB 连接管理 ====================
if (!MONGODB_URI) {
    console.error("❌ 致命错误: 未配置 MONGODB_URI 环境变量！");
    process.exit(1);
}

mongoose.connect(MONGODB_URI, {
    serverSelectionTimeoutMS: 8000
})
.then(() => console.log("✅ 已成功连接至 MongoDB 云数据库"))
.catch((err) => {
    console.error("❌ MongoDB 连接失败:", err.message);
    process.exit(1);
});

// ==================== 数据模型定义 ====================
// 1. 玩家金币账户表（由外部管理软件与本中转接口共同读写）
const walletSchema = new mongoose.Schema({
    userId: {
        type: String,
        required: true,
        unique: true,
        index: true,
        trim: true
    },
    coins: {
        type: Number,
        required: true,
        default: DEFAULT_INITIAL_COINS,
        min: 0
    },
    updatedBy: {
        type: String,
        default: "system"
    }
}, {
    timestamps: true,
    collection: "parrot_wallets"
});

// 2. 金币流水审计日志表（方便在管理端查看每次喂食、装扮、对话券消费明细）
const transactionSchema = new mongoose.Schema({
    userId: {
        type: String,
        required: true,
        index: true
    },
    type: {
        type: String,
        enum: ["SPEND", "ADMIN_ADD", "ADMIN_SET", "INIT"],
        required: true
    },
    amount: {
        type: Number,
        required: true
    },
    balanceAfter: {
        type: Number,
        required: true
    },
    reason: {
        type: String,
        default: ""
    }
}, {
    timestamps: true,
    collection: "parrot_coin_transactions"
});

const Wallet = mongoose.model("Wallet", walletSchema);
const Transaction = mongoose.model("Transaction", transactionSchema);

// ==================== 路由接口 ====================

// 0. Render 健康检查与唤醒探针
app.get("/", (req, res) => {
    res.json({
        service: "Parrot Sanctuary Coin Relay",
        status: "running",
        mongoState: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
        timestamp: new Date().toISOString()
    });
});

/**
 * 1. 拉取玩家最新金币（完全匹配前端 api.js 的 GET /api/coins?userId=xxx）
 * 若 MongoDB 中尚无该 userId，则自动初始化建档并返回初始金币
 */
app.get("/api/coins", async (req, res) => {
    try {
        const userId = (req.query.userId || "").trim();
        if (!userId) {
            return res.status(400).json({ error: "缺少必填参数 userId" });
        }

        let wallet = await Wallet.findOne({ userId });
        if (!wallet) {
            wallet = await Wallet.create({
                userId,
                coins: DEFAULT_INITIAL_COINS,
                updatedBy: "auto_init"
            });
            await Transaction.create({
                userId,
                type: "INIT",
                amount: DEFAULT_INITIAL_COINS,
                balanceAfter: wallet.coins,
                reason: "首次登录自动初始化金币账户"
            });
        }

        return res.json({
            userId: wallet.userId,
            coins: wallet.coins,
            updatedAt: wallet.updatedAt
        });
    } catch (err) {
        console.error("GET /api/coins 异常:", err);
        return res.status(500).json({ error: "服务器拉取金币失败", detail: err.message });
    }
});

/**
 * 2. 消费扣减金币（完全匹配前端 api.js 的 POST /api/coins/spend）
 * 使用 findOneAndUpdate 原子条件 { coins: { $gte: amount } } 杜绝并发透支
 */
app.post("/api/coins/spend", async (req, res) => {
    try {
        const { userId, amount, reason } = req.body;
        const cleanUserId = (userId || "").trim();
        const spendAmount = Number(amount);

        if (!cleanUserId || isNaN(spendAmount) || spendAmount <= 0) {
            return res.status(400).json({ error: "无效的 userId 或扣款金额 amount" });
        }

        // 原子扣款：仅当数据库中的余额 >= spendAmount 时才执行扣减
        const updatedWallet = await Wallet.findOneAndUpdate(
            { userId: cleanUserId, coins: { $gte: spendAmount } },
            {
                $inc: { coins: -spendAmount },
                $set: { updatedBy: "parrot_game_client" }
            },
            { new: true }
        );

        if (!updatedWallet) {
            const existing = await Wallet.findOne({ userId: cleanUserId });
            const currentCoins = existing ? existing.coins : 0;
            return res.status(402).json({
                success: false,
                error: "MongoDB 账户金币余额不足",
                coins: currentCoins
            });
        }

        // 异步写入消费明细日志
        await Transaction.create({
            userId: cleanUserId,
            type: "SPEND",
            amount: -spendAmount,
            balanceAfter: updatedWallet.coins,
            reason: reason || "游戏内消费"
        });

        return res.json({
            success: true,
            userId: updatedWallet.userId,
            coins: updatedWallet.coins
        });
    } catch (err) {
        console.error("POST /api/coins/spend 异常:", err);
        return res.status(500).json({ error: "扣款处理异常", detail: err.message });
    }
});

/**
 * 3. 预留给“外部金币管理软件”的调整接口（支持直接覆盖设置或增减金币）
 * 请求头需携带 x-admin-secret
 */
app.post("/api/coins/manage", async (req, res) => {
    try {
        const secret = req.headers["x-admin-secret"];
        if (secret !== ADMIN_SECRET) {
            return res.status(401).json({ error: "管理密钥校验失败 (x-admin-secret)" });
        }

        const { userId, mode, value, reason } = req.body;
        const cleanUserId = (userId || "").trim();
        const numVal = Number(value);

        if (!cleanUserId || isNaN(numVal)) {
            return res.status(400).json({ error: "参数错误，需要 userId 与数字 value" });
        }

        let wallet;
        if (mode === "set") {
            const safeVal = Math.max(0, numVal);
            wallet = await Wallet.findOneAndUpdate(
                { userId: cleanUserId },
                { $set: { coins: safeVal, updatedBy: "admin_app" } },
                { new: true, upsert: true }
            );
            await Transaction.create({
                userId: cleanUserId,
                type: "ADMIN_SET",
                amount: safeVal,
                balanceAfter: wallet.coins,
                reason: reason || "管理端直接设定金币"
            });
        } else {
            // 默认为增减模式 (add)
            wallet = await Wallet.findOneAndUpdate(
                { userId: cleanUserId },
                { $inc: { coins: numVal }, $set: { updatedBy: "admin_app" } },
                { new: true, upsert: true }
            );
            if (wallet.coins < 0) {
                wallet.coins = 0;
                await wallet.save();
            }
            await Transaction.create({
                userId: cleanUserId,
                type: "ADMIN_ADD",
                amount: numVal,
                balanceAfter: wallet.coins,
                reason: reason || "管理端增减金币"
            });
        }

        return res.json({
            success: true,
            userId: wallet.userId,
            coins: wallet.coins
        });
    } catch (err) {
        console.error("POST /api/coins/manage 异常:", err);
        return res.status(500).json({ error: "管理端修改金币失败", detail: err.message });
    }
});

/**
 * 4. 查询某玩家的最近 30 条金币变动流水
 */
app.get("/api/coins/history", async (req, res) => {
    try {
        const userId = (req.query.userId || "").trim();
        if (!userId) return res.status(400).json({ error: "缺少 userId" });

        const list = await Transaction.find({ userId })
            .sort({ createdAt: -1 })
            .limit(30)
            .lean();

        return res.json({ userId, history: list });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Parrot Coin Relay 服务已启动，监听端口: ${PORT}`);
});
