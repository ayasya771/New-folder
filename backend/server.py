from fastapi import FastAPI, APIRouter, HTTPException
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
from pathlib import Path
from pydantic import BaseModel, Field
from typing import List, Optional, Dict, Any
import uuid
from datetime import datetime, timezone, timedelta
import hashlib
import json

try:
    from scipy.optimize import linprog
    SCIPY_AVAILABLE = True
except Exception:
    SCIPY_AVAILABLE = False


ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')

# MongoDB connection
mongo_url = os.environ['MONGO_URL']
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ['DB_NAME']]

# Create the main app without a prefix
app = FastAPI()

# Create a router with the /api prefix
api_router = APIRouter(prefix="/api")


# -------------------------------
# Helpers & Utilities
# -------------------------------
SYNC_FIELDS = {"last_updated_ts", "version_hash", "sync_status", "is_deleted", "created_at", "updated_at", "_id"}


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def ensure_uuid(id_str: Optional[str] = None) -> str:
    return id_str if id_str else str(uuid.uuid4())


def normalized_doc_for_hash(doc: Dict[str, Any]) -> Dict[str, Any]:
    # Exclude sync and mongo-specific fields when hashing content
    return {k: v for k, v in doc.items() if k not in SYNC_FIELDS}


def compute_version_hash(doc: Dict[str, Any]) -> str:
    norm = normalized_doc_for_hash(doc)
    # Ensure consistent ordering for hashing
    encoded = json.dumps(norm, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


async def insert_with_uuid(collection_name: str, doc: Dict[str, Any]) -> Dict[str, Any]:
    # Inject ids and sync metadata
    doc["id"] = ensure_uuid(doc.get("id"))
    doc["_id"] = doc["id"]  # Avoid ObjectId; keep UUID as Mongo _id
    ts = now_utc()
    doc["created_at"] = ts
    doc["updated_at"] = ts
    doc["is_deleted"] = bool(doc.get("is_deleted", False))
    doc["sync_status"] = doc.get("sync_status", "synced")
    doc["last_updated_ts"] = ts
    doc["version_hash"] = compute_version_hash(doc)

    await db[collection_name].insert_one(doc)
    return doc


async def update_with_uuid(collection_name: str, id: str, updates: Dict[str, Any]) -> Dict[str, Any]:
    existing = await db[collection_name].find_one({"_id": id})
    if not existing:
        raise HTTPException(status_code=404, detail=f"{collection_name} with id {id} not found")

    merged = {**existing, **updates}
    merged["updated_at"] = now_utc()
    merged["last_updated_ts"] = merged["updated_at"]
    merged["version_hash"] = compute_version_hash(merged)

    await db[collection_name].replace_one({"_id": id}, merged)
    return merged


def strip_mongo(doc: Dict[str, Any]) -> Dict[str, Any]:
    if not doc:
        return doc
    d = dict(doc)
    # _id equals id already; drop it from payloads
    d.pop("_id", None)
    return d


# -------------------------------
# Pydantic Models (Domain)
# -------------------------------
class StatusCheck(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    client_name: str
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class StatusCheckCreate(BaseModel):
    client_name: str


class ResourceCreate(BaseModel):
    name: str
    capacity: float
    metadata: Optional[Dict[str, Any]] = None


class Resource(ResourceCreate):
    id: str
    created_at: datetime
    updated_at: datetime
    last_updated_ts: datetime
    version_hash: str
    sync_status: str
    is_deleted: bool


class RequestCreate(BaseModel):
    name: str
    demand: float
    metadata: Optional[Dict[str, Any]] = None


class RequestItem(RequestCreate):
    id: str
    created_at: datetime
    updated_at: datetime
    last_updated_ts: datetime
    version_hash: str
    sync_status: str
    is_deleted: bool


class ConstraintCreate(BaseModel):
    name: str
    type: str  # e.g., "limit", "ratio"
    payload: Dict[str, Any]


class ConstraintItem(ConstraintCreate):
    id: str
    created_at: datetime
    updated_at: datetime
    last_updated_ts: datetime
    version_hash: str
    sync_status: str
    is_deleted: bool


# Library domain
class BranchCreate(BaseModel):
    name: str
    address: Optional[str] = None


class Branch(BaseModel):
    id: str
    name: str
    address: Optional[str] = None
    created_at: datetime
    updated_at: datetime


class Policy(BaseModel):
    loan_period_days: int = 21
    fine_per_day: float = 0.25
    max_renewals: int = 2
    hold_expiry_days: int = 7


class PolicyUpdate(Policy):
    branch_id: str


class PolicyOut(Policy):
    branch_id: str


class ItemCreate(BaseModel):
    title: str
    author: Optional[str] = None
    isbn: Optional[str] = None
    branch_id: str
    tags: Optional[List[str]] = None


class Item(BaseModel):
    id: str
    title: str
    author: Optional[str] = None
    isbn: Optional[str] = None
    branch_id: str
    status: str  # available, on_loan, reserved
    tags: Optional[List[str]] = None
    created_at: datetime
    updated_at: datetime


class PatronCreate(BaseModel):
    name: str
    email: str


class Patron(BaseModel):
    id: str
    name: str
    email: str
    created_at: datetime
    updated_at: datetime


class Loan(BaseModel):
    id: str
    item_id: str
    patron_id: str
    branch_id: str
    checkout_at: datetime
    due_date: datetime
    returned_at: Optional[datetime] = None
    renewals: int = 0
    fine_accrued: float = 0.0


class Hold(BaseModel):
    id: str
    item_id: str
    patron_id: str
    status: str  # active, fulfilled, expired, cancelled
    position: int
    created_at: datetime
    expires_at: Optional[datetime] = None


class SyncPullRequest(BaseModel):
    since: Optional[datetime] = None
    collections: Optional[List[str]] = None


class SyncPushRequest(BaseModel):
    changes: Dict[str, List[Dict[str, Any]]]


class OptimizeSubmitRequest(BaseModel):
    job_name: Optional[str] = None
    use_current_data: bool = True


class RebalanceRequest(BaseModel):
    sku_key: str = "isbn"
    sku_value: str
    demand_weights: Dict[str, float]


# -------------------------------
# Basic Routes (no auth)
# -------------------------------
@api_router.get("/")
async def root():
    return {"message": "Hello World"}


@api_router.post("/status", response_model=StatusCheck)
async def create_status_check(input: StatusCheckCreate):
    status_dict = input.dict()
    status_obj = StatusCheck(**status_dict)
    await db.status_checks.insert_one({"_id": status_obj.id, **status_obj.dict()})
    return status_obj


@api_router.get("/status", response_model=List[StatusCheck])
async def get_status_checks():
    status_checks = await db.status_checks.find().to_list(1000)
    return [StatusCheck(**strip_mongo(sc)) for sc in status_checks]


# -------------------------------
# CRUD Endpoints (open)
# -------------------------------
@api_router.post("/resources", response_model=Resource)
async def create_resource(payload: ResourceCreate):
    doc = await insert_with_uuid("resources", {**payload.dict()})
    return Resource(**strip_mongo(doc))


@api_router.get("/resources", response_model=List[Resource])
async def list_resources():
    items = await db.resources.find({"is_deleted": False}).to_list(5000)
    return [Resource(**strip_mongo(i)) for i in items]


@api_router.post("/requests", response_model=RequestItem)
async def create_request_item(payload: RequestCreate):
    doc = await insert_with_uuid("requests", {**payload.dict()})
    return RequestItem(**strip_mongo(doc))


@api_router.get("/requests", response_model=List[RequestItem])
async def list_requests():
    items = await db.requests.find({"is_deleted": False}).to_list(5000)
    return [RequestItem(**strip_mongo(i)) for i in items]


@api_router.post("/constraints", response_model=ConstraintItem)
async def create_constraint(payload: ConstraintCreate):
    doc = await insert_with_uuid("constraints", {**payload.dict()})
    return ConstraintItem(**strip_mongo(doc))


@api_router.get("/constraints", response_model=List[ConstraintItem])
async def list_constraints():
    items = await db.constraints.find({"is_deleted": False}).to_list(5000)
    return [ConstraintItem(**strip_mongo(i)) for i in items]


# -------------------------------
# Library: Branches, Items, Patrons, Policies (open)
# -------------------------------
DEFAULT_POLICY = Policy()


async def get_policy_for_branch(branch_id: str) -> Policy:
    p = await db.policies.find_one({"branch_id": branch_id})
    if not p:
        return DEFAULT_POLICY
    return Policy(
        loan_period_days=p.get("loan_period_days", DEFAULT_POLICY.loan_period_days),
        fine_per_day=p.get("fine_per_day", DEFAULT_POLICY.fine_per_day),
        max_renewals=p.get("max_renewals", DEFAULT_POLICY.max_renewals),
        hold_expiry_days=p.get("hold_expiry_days", DEFAULT_POLICY.hold_expiry_days),
    )


@api_router.get("/policies", response_model=List[PolicyOut])
async def get_policies(branch_id: Optional[str] = None):
    if branch_id:
        p = await db.policies.find_one({"branch_id": branch_id})
        if not p:
            d = PolicyOut(branch_id=branch_id, **DEFAULT_POLICY.dict())
            return [d]
        return [PolicyOut(branch_id=p["branch_id"], loan_period_days=p["loan_period_days"], fine_per_day=p["fine_per_day"], max_renewals=p["max_renewals"], hold_expiry_days=p["hold_expiry_days"])]
    else:
        items = await db.policies.find().to_list(10000)
        return [PolicyOut(branch_id=i["branch_id"], loan_period_days=i["loan_period_days"], fine_per_day=i["fine_per_day"], max_renewals=i["max_renewals"], hold_expiry_days=i["hold_expiry_days"]) for i in items]


@api_router.post("/policies", response_model=PolicyOut)
async def upsert_policy(payload: PolicyUpdate):
    existing = await db.policies.find_one({"branch_id": payload.branch_id})
    body = {
        "branch_id": payload.branch_id,
        "loan_period_days": int(payload.loan_period_days),
        "fine_per_day": float(payload.fine_per_day),
        "max_renewals": int(payload.max_renewals),
        "hold_expiry_days": int(payload.hold_expiry_days),
    }
    if existing:
        await db.policies.update_one({"_id": existing["_id"]}, {"$set": {**body, "updated_at": now_utc(), "last_updated_ts": now_utc()}})
        doc = await db.policies.find_one({"_id": existing["_id"]})
    else:
        doc = await insert_with_uuid("policies", body)
    return PolicyOut(branch_id=doc["branch_id"], loan_period_days=doc["loan_period_days"], fine_per_day=doc["fine_per_day"], max_renewals=doc["max_renewals"], hold_expiry_days=doc["hold_expiry_days"])


@api_router.delete("/policies/{branch_id}")
async def delete_policy(branch_id: str):
    await db.policies.delete_many({"branch_id": branch_id})
    return {"ok": True}


@api_router.post("/branches", response_model=Branch)
async def create_branch(payload: BranchCreate):
    doc = await insert_with_uuid("branches", {**payload.dict()})
    return Branch(id=doc["id"], name=payload.name, address=payload.address, created_at=doc["created_at"], updated_at=doc["updated_at"]) 


@api_router.get("/branches", response_model=List[Branch])
async def list_branches():
    items = await db.branches.find().to_list(10000)
    return [Branch(id=i["id"], name=i.get("name"), address=i.get("address"), created_at=i["created_at"], updated_at=i["updated_at"]) for i in items]


@api_router.post("/items", response_model=Item)
async def create_item(payload: ItemCreate):
    doc = await insert_with_uuid("items", {**payload.dict(), "status": "available"})
    return Item(**{k: strip_mongo(doc)[k] for k in Item.model_fields})


@api_router.get("/items", response_model=List[Item])
async def list_items(q: Optional[str] = None, branch_id: Optional[str] = None):
    query: Dict[str, Any] = {}
    if branch_id:
        query["branch_id"] = branch_id
    if q:
        query["$or"] = [
            {"title": {"$regex": q, "$options": "i"}},
            {"author": {"$regex": q, "$options": "i"}},
            {"isbn": {"$regex": q, "$options": "i"}},
            {"tags": {"$elemMatch": {"$regex": q, "$options": "i"}}},
        ]
    items = await db.items.find(query).to_list(10000)
    return [Item(**strip_mongo(i)) for i in items]


@api_router.post("/patrons", response_model=Patron)
async def create_patron(payload: PatronCreate):
    doc = await insert_with_uuid("patrons", {**payload.dict()})
    return Patron(**{k: strip_mongo(doc)[k] for k in Patron.model_fields})


@api_router.get("/patrons", response_model=List[Patron])
async def list_patrons():
    items = await db.patrons.find().to_list(10000)
    return [Patron(**strip_mongo(i)) for i in items]


# -------------------------------
# Circulation (open)
# -------------------------------
class CheckoutRequest(BaseModel):
    item_id: str
    patron_id: str


class ReturnRequest(BaseModel):
    item_id: str


class RenewRequest(BaseModel):
    loan_id: str


class HoldRequest(BaseModel):
    item_id: str
    patron_id: str


@api_router.post("/circulation/checkout", response_model=Loan)
async def checkout(req: CheckoutRequest):
    item = await db.items.find_one({"_id": req.item_id})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    if item.get("status") != "available":
        raise HTTPException(status_code=400, detail="Item not available")

    # If holds exist, only first in queue can checkout
    hold = await db.holds.find_one({"item_id": req.item_id, "status": "active"}, sort=[("position", 1)])
    if hold and hold.get("patron_id") != req.patron_id:
        raise HTTPException(status_code=400, detail="Item reserved for another patron")

    patron = await db.patrons.find_one({"_id": req.patron_id})
    if not patron:
        raise HTTPException(status_code=404, detail="Patron not found")

    branch_id = item["branch_id"]
    policy = await get_policy_for_branch(branch_id)
    due = now_utc() + timedelta(days=policy.loan_period_days)

    loan_doc = {
        "id": str(uuid.uuid4()),
        "_id": None,
        "item_id": req.item_id,
        "patron_id": req.patron_id,
        "branch_id": branch_id,
        "checkout_at": now_utc(),
        "due_date": due,
        "returned_at": None,
        "renewals": 0,
        "fine_accrued": 0.0,
    }
    loan_doc["_id"] = loan_doc["id"]

    await db.loans.insert_one(loan_doc)
    await db.items.update_one({"_id": req.item_id}, {"$set": {"status": "on_loan", "updated_at": now_utc()}})

    if hold and hold.get("patron_id") == req.patron_id:
        await db.holds.update_one({"_id": hold["id"]}, {"$set": {"status": "fulfilled"}})

    return Loan(**strip_mongo(loan_doc))


@api_router.post("/circulation/return")
async def return_item(req: ReturnRequest):
    item = await db.items.find_one({"_id": req.item_id})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    loan = await db.loans.find_one({"item_id": req.item_id, "returned_at": None}, sort=[("checkout_at", -1)])
    if not loan:
        raise HTTPException(status_code=404, detail="Active loan not found for item")

    branch_id = item["branch_id"]
    policy = await get_policy_for_branch(branch_id)

    now = now_utc()
    fine = 0.0
    if now > loan["due_date"]:
        days_over = (now - loan["due_date"]).days
        fine = max(0, days_over) * float(policy.fine_per_day)

    await db.loans.update_one({"_id": loan["id"]}, {"$set": {"returned_at": now, "fine_accrued": fine}})

    next_hold = await db.holds.find_one({"item_id": req.item_id, "status": "active"}, sort=[("position", 1)])
    if next_hold:
        exp = now + timedelta(days=policy.hold_expiry_days)
        await db.items.update_one({"_id": req.item_id}, {"$set": {"status": "reserved", "updated_at": now, "reserve_for": next_hold["patron_id"], "reserve_expires_at": exp}})
    else:
        await db.items.update_one({"_id": req.item_id}, {"$set": {"status": "available", "updated_at": now}, "$unset": {"reserve_for": "", "reserve_expires_at": ""}})

    return {"fine": fine}


@api_router.post("/circulation/renew", response_model=Loan)
async def renew(req: RenewRequest):
    loan = await db.loans.find_one({"_id": req.loan_id})
    if not loan or loan.get("returned_at"):
        raise HTTPException(status_code=404, detail="Active loan not found")

    item = await db.items.find_one({"_id": loan["item_id"]})
    policy = await get_policy_for_branch(item["branch_id"])

    if loan.get("renewals", 0) >= policy.max_renewals:
        raise HTTPException(status_code=400, detail="Max renewals reached")

    hold = await db.holds.find_one({"item_id": loan["item_id"], "status": "active"})
    if hold:
        raise HTTPException(status_code=400, detail="Renewal blocked due to active holds")

    new_due = loan["due_date"] + timedelta(days=policy.loan_period_days)
    await db.loans.update_one({"_id": loan["id"]}, {"$set": {"due_date": new_due, "renewals": loan.get("renewals", 0) + 1}})
    loan = await db.loans.find_one({"_id": loan["id"]})
    return Loan(**strip_mongo(loan))


@api_router.post("/holds/place", response_model=Hold)
async def place_hold(req: HoldRequest):
    item = await db.items.find_one({"_id": req.item_id})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    count = await db.holds.count_documents({"item_id": req.item_id, "status": "active"})
    pos = count + 1

    hold_doc = {
        "id": str(uuid.uuid4()),
        "_id": None,
        "item_id": req.item_id,
        "patron_id": req.patron_id,
        "status": "active",
        "position": pos,
        "created_at": now_utc(),
        "expires_at": None,
    }
    hold_doc["_id"] = hold_doc["id"]
    await db.holds.insert_one(hold_doc)

    if item.get("status") == "available" and pos == 1:
        policy = await get_policy_for_branch(item["branch_id"])
        exp = now_utc() + timedelta(days=policy.hold_expiry_days)
        await db.items.update_one({"_id": req.item_id}, {"$set": {"status": "reserved", "reserve_for": req.patron_id, "reserve_expires_at": exp, "updated_at": now_utc()}})

    return Hold(**strip_mongo(hold_doc))


@api_router.get("/holds", response_model=List[Hold])
async def list_holds(item_id: Optional[str] = None, patron_id: Optional[str] = None, status: Optional[str] = None):
    q: Dict[str, Any] = {}
    if item_id:
        q["item_id"] = item_id
    if patron_id:
        q["patron_id"] = patron_id
    if status:
        q["status"] = status
    items = await db.holds.find(q).sort("position", 1).to_list(10000)
    return [Hold(**strip_mongo(i)) for i in items]


# -------------------------------
# Reports (open)
# -------------------------------
@api_router.get("/reports/overdue")
async def report_overdue():
    items = await db.loans.find({"returned_at": None, "due_date": {"$lt": now_utc()}}).to_list(10000)
    return [strip_mongo(i) for i in items]


@api_router.get("/reports/popular-items")
async def report_popular_items(limit: int = 10):
    pipeline = [
        {"$group": {"_id": "$item_id", "count": {"$sum": 1}}},
        {"$sort": {"count": -1}},
        {"$limit": int(limit)},
    ]
    agg = await db.loans.aggregate(pipeline).to_list(1000)
    results = []
    for a in agg:
        item = await db.items.find_one({"_id": a["_id"]})
        results.append({"item_id": a["_id"], "count": a["count"], "title": item.get("title") if item else None, "isbn": item.get("isbn") if item else None})
    return results


@api_router.get("/reports/fines")
async def report_fines():
    pipeline = [
        {"$match": {"returned_at": {"$ne": None}}},
        {"$group": {"_id": None, "total_fines": {"$sum": "$fine_accrued"}}},
    ]
    agg = await db.loans.aggregate(pipeline).to_list(10)
    total = agg[0]["total_fines"] if agg else 0.0
    return {"total_fines": total}


# -------------------------------
# Sync (open)
# -------------------------------
ALL_COLLECTIONS = [
    "resources",
    "requests",
    "constraints",
    "optimization_jobs",
    "optimization_results",
    "branches",
    "items",
    "patrons",
    "loans",
    "holds",
    "policies",
]


@api_router.post("/sync/pull")
async def sync_pull(req: SyncPullRequest):
    collections = req.collections or ALL_COLLECTIONS
    since = req.since
    result = {}
    for col in collections:
        query: Dict[str, Any] = {}
        if since is not None:
            query["last_updated_ts"] = {"$gt": since}
        items = await db[col].find(query).to_list(10000)
        result[col] = [strip_mongo(i) for i in items]
    return {"collections": result, "since": since, "server_ts": now_utc()}


@api_router.post("/sync/push")
async def sync_push(req: SyncPushRequest):
    applied = {}
    conflicts = []
    for col, docs in req.changes.items():
        count = 0
        for incoming in docs:
            iid = incoming.get("id") or incoming.get("_id") or ensure_uuid()
            incoming["id"] = iid
            incoming["_id"] = iid
            incoming.setdefault("is_deleted", False)
            incoming.setdefault("sync_status", "synced")
            incoming.setdefault("created_at", now_utc())
            incoming.setdefault("updated_at", now_utc())
            incoming.setdefault("last_updated_ts", incoming["updated_at"])
            incoming["version_hash"] = compute_version_hash(incoming)

            existing = await db[col].find_one({"_id": iid})
            if not existing:
                await db[col].insert_one(incoming)
                count += 1
            else:
                server_ts = existing.get("last_updated_ts")
                client_ts = incoming.get("last_updated_ts")
                if client_ts and server_ts and client_ts >= server_ts:
                    merged = {**existing, **incoming}
                    merged["updated_at"] = now_utc()
                    merged["last_updated_ts"] = merged["updated_at"]
                    merged["version_hash"] = compute_version_hash(merged)
                    await db[col].replace_one({"_id": iid}, merged)
                    count += 1
                else:
                    conflicts.append({
                        "collection": col,
                        "id": iid,
                        "server": strip_mongo(existing),
                        "client": strip_mongo(incoming),
                    })
        applied[col] = count

    return {"applied": applied, "conflicts": conflicts, "server_ts": now_utc()}


# -------------------------------
# Optimization (open)
# -------------------------------
@api_router.post("/optimize/submit")
async def submit_optimization(req: OptimizeSubmitRequest):
    if not SCIPY_AVAILABLE:
        raise HTTPException(status_code=503, detail="SciPy not available on server. Please install scipy to enable optimization.")

    job_id = str(uuid.uuid4())
    job = {
        "id": job_id,
        "_id": job_id,
        "name": req.job_name or f"allocation-job-{job_id[:8]}",
        "status": "running",
        "created_at": now_utc(),
        "updated_at": now_utc(),
        "last_updated_ts": now_utc(),
        "sync_status": "synced",
        "is_deleted": False,
        "payload": {"use_current_data": req.use_current_data},
    }
    job["version_hash"] = compute_version_hash(job)
    await db.optimization_jobs.insert_one(job)

    resources = await db.resources.find({"is_deleted": False}).to_list(10000)
    requests_items = await db.requests.find({"is_deleted": False}).to_list(10000)

    if not resources or not requests_items:
        await db.optimization_jobs.update_one({"_id": job_id}, {"$set": {"status": "failed", "updated_at": now_utc(), "last_updated_ts": now_utc(), "error": "Need at least one resource and one request"}})
        raise HTTPException(status_code=400, detail="Need at least one resource and one request to optimize.")

    R = len(resources)
    Q = len(requests_items)
    n_vars = R * Q

    c = [-1.0] * n_vars

    A_ub = []
    b_ub = []

    for i, r in enumerate(resources):
        row = [0.0] * n_vars
        for j in range(Q):
            idx = i * Q + j
            row[idx] = 1.0
        A_ub.append(row)
        b_ub.append(float(r.get("capacity", 0.0)))

    for j, req_item in enumerate(requests_items):
        row = [0.0] * n_vars
        for i in range(R):
            idx = i * Q + j
            row[idx] = 1.0
        A_ub.append(row)
        b_ub.append(float(req_item.get("demand", 0.0)))

    bounds = [(0, None) for _ in range(n_vars)]

    res = linprog(c=c, A_ub=A_ub, b_ub=b_ub, bounds=bounds, method="highs")

    if not res.success:
        await db.optimization_jobs.update_one({"_id": job_id}, {"$set": {"status": "failed", "updated_at": now_utc(), "last_updated_ts": now_utc(), "error": res.message}})
        raise HTTPException(status_code=500, detail=f"Optimization failed: {res.message}")

    x = res.x
    allocation = []
    decision_vars = {}
    for i, r in enumerate(resources):
        for j, q in enumerate(requests_items):
            idx = i * Q + j
            val = float(x[idx])
            if val > 1e-9:
                allocation.append({
                    "resource_id": r["id"],
                    "resource_name": r.get("name"),
                    "request_id": q["id"],
                    "request_name": q.get("name"),
                    "amount": val,
                })
            decision_vars[f"x[{r['id']}|{q['id']}]"] = val

    result_id = str(uuid.uuid4())
    result_doc = {
        "id": result_id,
        "_id": result_id,
        "job_id": job_id,
        "objective_value": float(-res.fun),
        "decision_vars": decision_vars,
        "allocation": allocation,
        "solver": "scipy-highs",
        "status": "completed",
        "created_at": now_utc(),
        "updated_at": now_utc(),
        "last_updated_ts": now_utc(),
        "sync_status": "synced",
        "is_deleted": False,
    }
    result_doc["version_hash"] = compute_version_hash(result_doc)
    await db.optimization_results.insert_one(result_doc)

    await db.optimization_jobs.update_one({"_id": job_id}, {"$set": {"status": "completed", "result_id": result_id, "updated_at": now_utc(), "last_updated_ts": now_utc()}})

    payload = {"job": strip_mongo(job) | {"status": "completed", "result_id": result_id}, "result": strip_mongo(result_doc)}
    return payload


@api_router.get("/optimize/jobs")
async def list_jobs():
    items = await db.optimization_jobs.find().sort("created_at", -1).to_list(10000)
    return [strip_mongo(i) for i in items]


@api_router.get("/optimize/jobs/{job_id}")
async def get_job(job_id: str):
    doc = await db.optimization_jobs.find_one({"_id": job_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Job not found")
    return strip_mongo(doc)


@api_router.get("/optimize/results/{result_id}")
async def get_result(result_id: str):
    doc = await db.optimization_results.find_one({"_id": result_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Result not found")
    return strip_mongo(doc)


# Include the router in the main app
app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=os.environ.get('CORS_ORIGINS', '*').split(','),
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)


@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()