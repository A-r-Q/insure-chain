# InsureChain — 基于 Hyperledger Fabric 的跨保司防骗保与协同理赔系统

> 面向商业医疗险（费用补偿原则）的 4 物理组织 Hyperledger Fabric 2.5.12 联盟链防骗保与协同理赔概念验证系统。  
> **核心文档**：[系统架构](./doc/规范/架构.md) ｜ [技术实现与核心算法白皮书](./doc/规范/技术实现与核心算法白皮书.md) ｜ [链码与账本契约](./doc/契约/链码与账本契约.md) ｜ [数据库设计](./doc/契约/数据库设计.md) ｜ [REST API 接口说明](./doc/契约/接口说明.md)

---

## 1. 项目概述与核心能力

InsureChain 基于 **Hyperledger Fabric 2.5.12 四物理组织联盟链（`HospitalMSP` / `InsurerAMSP` / `InsurerBMSP` / `RegulatorMSP`）+ 5 个私有数据集合（PDC）+ `OutOf(2)` 跨组织背书 + `claims-cc v2.6` 智能合约**，在病历明文留存本地、竞争保司数据物理隔离与多组织背书防篡改的前提下，实现以下核心机制：

1. **多组织隐私隔离与患者密码学主权**：通过 5 个 `memberOnlyRead/Write: true` 私有数据集合实现医院病历与保司核赔明细物理隔离；链码原生校验患者 **ECDSA P-256** 签名与单调递增 `nonce`（防越权代签与重放），并支持链码原生直赔预授权协议 `MANDATE`（零接触私钥派生授权、单次限额硬控与撤权级联失效）。
2. **基于原生 MVCC 的并发防透支与可控拒绝落链**：通过状态键收敛（`INVOICE~invoiceId`）借力 Fabric 原生 MVCC 防止同毫秒并发透支；后端多组织网关（`gatewayPool.ts`）捕获 `MVCC_READ_CONFLICT` 后记录审计索引并自动重提 1 次，由智能合约执行**可控拒绝落链**（不扣余额但写入拒赔单与不可篡改 `FraudAlert`）。
3. **纯 JS 32-bit Pedersen ZKP 保密核赔**：基于 `secp256k1` 椭圆曲线实现 Pedersen 承诺（公共账本金额置为 `null`）、加法同态账目守恒、32-bit 位分解 CDS Sigma OR 范围证明（防范有限域负数模回绕超额攻击）与 Schnorr 零余额归零证明，并支持监管经专属 PDC 开封核验。
4. **链上六维脱敏联防（R1–R6）与链下授权 PDC 协同**：链上实时执行超额/清零（R1）、高频与累犯（R2）、跨院重叠（R3）、全网黑名单（R4）、四维脱敏实体关联图谱（R5）与医院独立密钥加盐 15 天分解住院检测（R6）；链下保司端读取授权 PDC 后执行 **2025/2026 首版 19/19 商保创新药三桶自动理算**与 **F1–F10 可解释风险评分**，并配套 AES-256-GCM 加密原件锚定、链码事件 SSE 实时推送与 `RegulatorMSP` X.509 签名取证报告。

> **概念验证边界声明**：底层链网为真实 4 物理组织容器与独立 X.509 证书隔离；演示应用层合为单 Express 进程与单 SQLite 库，且入链前医疗源头真实性需在生产环境对接财政电子票据签名、国家医保结算回执及医保电子凭证法定 CA（详见 [系统架构](./doc/规范/架构.md) 与 [技术白皮书](./doc/规范/技术实现与核心算法白皮书.md)）。

---

## 2. 项目成员与分工

- **徐子皓**：4 组织 Fabric 网络搭建、智能合约与 ZKP 密码学模块、后端 Gateway 与核心业务服务
- **汪祺睿**：系统文档、测试用例设计

---

## 3. 技术栈总览

| 层级 | 技术选型 | 运行位置 |
| :--- | :--- | :--- |
| **联盟链网络** | Hyperledger Fabric `2.5.12`（4 独立 Peer + 1 Raft Orderer，LevelDB，5 PDC） | WSL2 Ubuntu 22.04 + Docker |
| **智能合约** | Node.js `fabric-contract-api` (`claims-cc v2.6`) + 纯 JS `BigInt` ZKP | 4 个独立 `fabric-nodeenv:2.5` 容器 |
| **后端服务** | Node.js v22 + TypeScript + Express + `@hyperledger/fabric-gateway` + `node:sqlite` | Windows 宿主机 (`:3000`) |
| **前端工作台** | Vue 3 + Vite + TypeScript + Element Plus + ECharts（6 角色独立工作台） | Windows 宿主机 (`:5173`) |

---

## 4. 仓库目录结构

```text
insure-chain/
├── README.md                   # 项目总览与快速启动指南
├── network/                    # 4 组织 Fabric 网络编排、OutOf(2) 策略、5 PDC 配置与部署脚本
├── chaincode/                  # claims-cc v2.6 智能合约、32-bit Pedersen ZKP 引擎与 11 项单元测试
├── backend/                    # Express 多组织 Gateway、10 个领域服务、8 表 SQLite Schema 与 23 项 E2E 测试
├── frontend/                   # Vue 3 六角色协同工作台与可视化组件（ZKP 32-bit 矩阵、三桶理算图、监管 4 图）
├── scripts/                    # 一键启动脚本 (start-dev.ps1) 与演示剧本 (demo_show.md)
└── doc/
    ├── 规范/                   # 系统架构、技术实现与核心算法白皮书、冻结抉择、开发约定与路线图
    └── 契约/                   # 需求规格说明书、链码与账本契约、数据库设计、REST API 接口说明
```

---

## 5. 快速启动与自动化测试

### 5.1 启动 4 组织 Fabric 联盟链（WSL2 Ubuntu 22.04）
```bash
cd /mnt/c/Users/<user>/Desktop/qukuailian/insure-chain/network/scripts
./network.sh up
./deployCC.sh
```

### 5.2 安装依赖并启动后端与前端（Windows PowerShell）
```powershell
# 后端 (:3000)
cd backend
npm install
npm run start

# 前端 (:5173)
cd frontend
npm install
npm run dev
```
或直接运行根目录一键启动脚本：`.\scripts\start-dev.ps1`。

### 5.3 运行自动化验证套件
```powershell
# 1. 智能合约与 Pedersen ZKP 单元测试（11/11 PASS）
cd chaincode; npm test

# 2. 4 组织实链端到端集成测试（TC-01 ~ TC-23，23/23 PASS）
cd backend; npm run test:e2e

# 3. 灌入实链演示基线数据
cd backend; npm run seed:demo
```
