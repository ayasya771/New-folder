Advanced Library Resource Optimization — Project Overview

This project delivers a desktop-first, offline-capable library management and optimization system with a FastAPI backend and a React admin console. It supports day-to-day circulation (branches, items, patrons, loans, holds) and mathematical optimization for resource allocation and inter-branch rebalancing.

Technologies Used
- Backend: FastAPI (Python) with Motor (async MongoDB driver). All records use UUIDs; Mongo ObjectId is avoided by setting _id = id.
- Data & Sync: MongoDB stores domain data plus sync metadata (created_at, updated_at, last_updated_ts, version_hash, sync_status, is_deleted). Delta sync is provided via /api/sync/pull and /api/sync/push with Last-Write-Wins (LWW) conflict resolution.
- Security: JWT authentication (python-jose) with role-based access (admin, staff, auditor); password hashing via passlib.
- Frontend: React (Create React App) with Tailwind utilities, Axios for API calls. Frontend uses REACT_APP_BACKEND_URL and always hits /api-prefixed routes.
- Ops: Services run under supervisor; backend binds 0.0.0.0:8001. No URLs are hardcoded.

Core Domain Features
- Branches, Items (books/media), Patrons.
- Circulation: Checkout, Return (with fine calculation), Renew (policy-limited), Holds with queueing and expiry.
- Policies: Per-branch loan rules (loan_period_days, fine_per_day, max_renewals, hold_expiry_days) with safe defaults; effective policy applied at runtime.
- Reports: Overdue loans, Popular items, Total fines.

Mathematical Optimization
1) Allocation Optimization (Linear Program)
- Purpose: Allocate limited resources to meet as much demand as possible.
- Variables: x[i,j] ≥ 0 (allocation from resource i to request j).
- Objective: Maximize Σ_i Σ_j x[i,j] (implemented as minimize −Σ x using SciPy linprog with HiGHS).
- Constraints: For each resource i, Σ_j x[i,j] ≤ capacity_i; for each request j, Σ_i x[i,j] ≤ demand_j; x[i,j] ≥ 0.
- Output: Objective value (served demand), decision vector, and a readable allocation list.

2) Inter-Branch Rebalancing (Linear Program)
- Purpose: Minimize the number of transfers to reach a target distribution of copies for a SKU across branches based on demand weights.
- Variables: t[i→j] ≥ 0 (copies moved from branch i to branch j).
- Target: target_j = total_available × (weight_j / Σ weights).
- Constraints: For each source i, Σ_j t[i→j] ≤ surplus_i; for each destination j, Σ_i t[i→j] ≥ deficit_j (relaxed to ≤ deficit if needed for feasibility).
- Objective: Minimize Σ_{i≠j} t[i→j].
- Output: Transfer plan with from_branch, to_branch, copies.