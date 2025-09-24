import { useCallback, useEffect, useMemo, useState } from "react";
import "./App.css";
import axios from "axios";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const API = `${BACKEND_URL}/api`;

function useApi() {
  const client = useMemo(() => axios.create({ baseURL: API }), []);
  return client;
}

function Table({ columns, rows, sortKey, sortDir, onSort, testId }) {
  const sorted = [...rows].sort((a, b) => {
    const av = a[sortKey]; const bv = b[sortKey];
    if (av === bv) return 0;
    return (av > bv ? 1 : -1) * (sortDir === 'asc' ? 1 : -1);
  });
  return (
    <table className="table" data-testid={testId}>
      <thead>
        <tr>
          {columns.map(col => (
            <th key={col.key}>
              <button data-testid={`${testId}-sort-${col.key}`} onClick={() => onSort(col.key)}>{col.label}</button>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sorted.map((r, idx) => (
          <tr key={r.id || idx}>
            {columns.map(col => (<td key={col.key}>{col.render ? col.render(r[col.key], r) : String(r[col.key] ?? '')}</td>))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function useSort(initialKey) {
  const [sortKey, setSortKey] = useState(initialKey);
  const [sortDir, setSortDir] = useState('asc');
  const onSort = (key) => {
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortKey(key); setSortDir('asc'); }
  };
  return { sortKey, sortDir, onSort };
}

function usePagination(rows, pageSize = 10) {
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
  const next = () => setPage(p => Math.min(totalPages, p + 1));
  const prev = () => setPage(p => Math.max(1, p - 1));
  useEffect(() => { if (page > totalPages) setPage(totalPages); }, [rows.length, totalPages]);
  return { page, totalPages, pageRows, next, prev, setPage };
}

function App() {
  const api = useApi();
  const [hello, setHello] = useState(null);
  const [error, setError] = useState("");

  // Core data
  const [resources, setResources] = useState([]);
  const [requests, setRequests] = useState([]);

  // Library domain
  const [branches, setBranches] = useState([]);
  const [patrons, setPatrons] = useState([]);
  const [items, setItems] = useState([]);

  // Forms
  const [resForm, setResForm] = useState({ name: "", capacity: "" });
  const [reqForm, setReqForm] = useState({ name: "", demand: "" });
  const [branchForm, setBranchForm] = useState({ name: "", address: "" });
  const [patronForm, setPatronForm] = useState({ name: "", email: "" });
  const [itemForm, setItemForm] = useState({ title: "", isbn: "", branch_id: "" });

  const [checkoutForm, setCheckoutForm] = useState({ item_id: "", patron_id: "" });
  const [returnForm, setReturnForm] = useState({ item_id: "" });
  const [holdForm, setHoldForm] = useState({ item_id: "", patron_id: "" });

  const [job, setJob] = useState(null);
  const [result, setResult] = useState(null);

  const [reports, setReports] = useState({ overdue: [], fines: null, popular: [] });

  const [rebalance, setRebalance] = useState({ sku_key: "isbn", sku_value: "", demand_weights: {} });
  const [rebalanceOut, setRebalanceOut] = useState(null);

  // Branch Policies
  const defaultPolicy = { loan_period_days: 21, fine_per_day: 0.25, max_renewals: 2, hold_expiry_days: 7 };
  const [policyBranchId, setPolicyBranchId] = useState("");
  const [policyForm, setPolicyForm] = useState({ ...defaultPolicy, branch_id: "" });
  const [policyFetched, setPolicyFetched] = useState(null);

  const initialPing = useCallback(async () => {
    try {
      const r = await axios.get(`${API}/`);
      setHello(r.data.message);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => { initialPing(); }, [initialPing]);

  const refreshCore = useCallback(async () => {
    try {
      const [rs, qs] = await Promise.all([
        api.get(`/resources`),
        api.get(`/requests`),
      ]);
      setResources(rs.data); setRequests(qs.data);
    } catch (e) { setError(String(e)); }
  }, [api]);

  const refreshLibrary = useCallback(async () => {
    try {
      const [bs, ps, is] = await Promise.all([
        api.get(`/branches`),
        api.get(`/patrons`),
        api.get(`/items`),
      ]);
      setBranches(bs.data); setPatrons(ps.data); setItems(is.data);
      if (Object.keys(rebalance.demand_weights).length === 0) {
        const map = {}; bs.data.forEach(b => map[b.id] = 1);
        setRebalance(r => ({ ...r, demand_weights: map }));
      }
    } catch (e) { setError(String(e)); }
  }, [api, rebalance.demand_weights]);

  useEffect(() => { refreshCore(); refreshLibrary(); }, [refreshCore, refreshLibrary]);

  // Policy helpers
  const loadPolicy = async (branch_id) => {
    if (!branch_id) return;
    try {
      const r = await api.get(`/policies`, { params: { branch_id } });
      const p = r.data?.[0];
      setPolicyFetched(p);
      setPolicyForm({ branch_id, loan_period_days: p?.loan_period_days ?? 21, fine_per_day: p?.fine_per_day ?? 0.25, max_renewals: p?.max_renewals ?? 2, hold_expiry_days: p?.hold_expiry_days ?? 7 });
    } catch (e) { setError(String(e)); }
  };

  const savePolicy = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/policies`, policyForm);
      await loadPolicy(policyForm.branch_id);
      alert("Policy saved");
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const deletePolicy = async () => {
    if (!policyBranchId) return;
    try {
      await api.delete(`/policies/${policyBranchId}`);
      await loadPolicy(policyBranchId);
      alert("Policy removed (branch will use default)");
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  // Core create
  const createResource = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/resources`, { name: resForm.name, capacity: parseFloat(resForm.capacity) });
      setResForm({ name: "", capacity: "" });
      await refreshCore();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const createRequest = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/requests`, { name: reqForm.name, demand: parseFloat(reqForm.demand) });
      setReqForm({ name: "", demand: "" });
      await refreshCore();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const runOptimization = async () => {
    setError(""); setJob(null); setResult(null);
    try {
      const r = await api.post(`/optimize/submit`, { use_current_data: true });
      setJob(r.data.job); setResult(r.data.result);
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  // Library create
  const createBranch = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/branches`, { ...branchForm }); setBranchForm({ name: "", address: "" });
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const createPatron = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/patrons`, { ...patronForm }); setPatronForm({ name: "", email: "" });
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const createItem = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/items`, { ...itemForm }); setItemForm({ title: "", isbn: "", branch_id: "" });
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const doCheckout = async (e) => {
    e.preventDefault(); setError("");
    try {
      const r = await api.post(`/circulation/checkout`, { ...checkoutForm });
      alert(`Checked out. Loan due: ${r.data.due_date}`);
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const doReturn = async (e) => {
    e.preventDefault(); setError("");
    try {
      const r = await api.post(`/circulation/return`, { ...returnForm });
      alert(`Returned. Fine: $${r.data.fine?.toFixed?.(2) ?? r.data.fine}`);
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const placeHold = async (e) => {
    e.preventDefault(); setError("");
    try {
      await api.post(`/holds/place`, { ...holdForm });
      await refreshLibrary();
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const loadReports = async () => {
    setError("");
    try {
      const [overdue, fines, popular] = await Promise.all([
        api.get(`/reports/overdue`),
        api.get(`/reports/fines`),
        api.get(`/reports/popular-items`),
      ]);
      setReports({ overdue: overdue.data, fines: fines.data, popular: popular.data });
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  const runRebalance = async () => {
    setError(""); setRebalanceOut(null);
    try {
      const r = await api.post(`/optimize/rebalance`, rebalance);
      setRebalanceOut(r.data);
    } catch (e1) { setError(String(e1?.response?.data?.detail || e1.message)); }
  };

  // Sorting and pagination hooks for tables
  const resSort = useSort('name');
  const reqSort = useSort('name');
  const branchSort = useSort('name');
  const patronSort = useSort('name');
  const itemSort = useSort('title');

  const resPage = usePagination(resources, 10);
  const reqPage = usePagination(requests, 10);
  const branchPage = usePagination(branches, 10);
  const patronPage = usePagination(patrons, 10);
  const itemPage = usePagination(items, 10);

  return (
    <div className="container" data-testid="admin-console">
      <header className="py-4">
        <a className="App-link" href="https://emergent.sh" target="_blank" rel="noopener noreferrer" data-testid="brand-link">
          <img alt="emergent" src="https://avatars.githubusercontent.com/in/1201222?s=120&u=2686cf91179bbafbc7a71bfbc43004cf9ae1acea&v=4" />
        </a>
        <p className="mt-2">{hello ? `Backend says: ${hello}` : "Connecting..."}</p>
      </header>

      {error && (
        <div className="card" data-testid="error-banner">
          <div className="badge">Error</div>
          <div className="mt-2 text-red-600">{error}</div>
        </div>
      )}

      {/* Policies */}
      <section className="card" data-testid="policy-section">
        <h3 className="mb-2 font-semibold">Branch Policy</h3>
        <div>
          <label>Branch</label>
          <select data-testid="policy-branch-select" value={policyBranchId} onChange={(e)=>{ setPolicyBranchId(e.target.value); setPolicyForm(f=>({ ...f, branch_id: e.target.value })); loadPolicy(e.target.value); }}>
            <option value="">Select branch</option>
            {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        {policyBranchId && (
          <form onSubmit={savePolicy} className="mt-3" data-testid="policy-form">
            <div className="grid">
              <div className="card">
                <label>Loan Period (days)</label>
                <input type="number" data-testid="policy-loan-period" value={policyForm.loan_period_days} onChange={(e)=>setPolicyForm(v=>({...v, loan_period_days: Number(e.target.value)}))} />
                <label className="mt-2">Fine per day</label>
                <input type="number" step="0.01" data-testid="policy-fine-per-day" value={policyForm.fine_per_day} onChange={(e)=>setPolicyForm(v=>({...v, fine_per_day: Number(e.target.value)}))} />
                <label className="mt-2">Max renewals</label>
                <input type="number" data-testid="policy-max-renewals" value={policyForm.max_renewals} onChange={(e)=>setPolicyForm(v=>({...v, max_renewals: Number(e.target.value)}))} />
                <label className="mt-2">Hold expiry (days)</label>
                <input type="number" data-testid="policy-hold-expiry" value={policyForm.hold_expiry_days} onChange={(e)=>setPolicyForm(v=>({...v, hold_expiry_days: Number(e.target.value)}))} />
                <div className="mt-3">
                  <button type="submit" data-testid="policy-save-button">Save Policy</button>
                  <button type="button" onClick={deletePolicy} style={{ marginLeft: 8 }} data-testid="policy-delete-button">Remove Policy</button>
                </div>
              </div>
              <div className="card">
                <div className="font-semibold">Effective Policy</div>
                <div className="text-sm text-gray-500">Defaults are applied when branch has no explicit policy.</div>
                <div className="mt-2">
                  <div>Loan days: {policyFetched?.loan_period_days ?? defaultPolicy.loan_period_days}</div>
                  <div>Fine/day: {policyFetched?.fine_per_day ?? defaultPolicy.fine_per_day}</div>
                  <div>Max renewals: {policyFetched?.max_renewals ?? defaultPolicy.max_renewals}</div>
                  <div>Hold expiry: {policyFetched?.hold_expiry_days ?? defaultPolicy.hold_expiry_days}</div>
                </div>
              </div>
            </div>
          </form>
        )}
      </section>

      {/* Resources/Requests with sorting+paging */}
      <section className="grid mt-4">
        <form className="card" onSubmit={createResource} data-testid="create-resource-form">
          <h3 className="mb-2 font-semibold">Create Resource</h3>
          <label htmlFor="res-name">Name</label>
          <input id="res-name" data-testid="resource-name-input" value={resForm.name} onChange={(e) => setResForm(v => ({ ...v, name: e.target.value }))} required />
          <label htmlFor="res-capacity" className="mt-2">Capacity</label>
          <input id="res-capacity" data-testid="resource-capacity-input" type="number" step="0.01" value={resForm.capacity} onChange={(e) => setResForm(v => ({ ...v, capacity: e.target.value }))} required />
          <div className="mt-3">
            <button type="submit" data-testid="create-resource-submit">Add Resource</button>
          </div>
        </form>

        <div className="card" data-testid="resources-table">
          <h3 className="mb-2 font-semibold">Resources</h3>
          <Table
            columns={[{key:'name',label:'Name'},{key:'capacity',label:'Capacity'}]}
            rows={resPage.pageRows}
            sortKey={resSort.sortKey}
            sortDir={resSort.sortDir}
            onSort={resSort.onSort}
            testId="resources-table"
          />
          <div className="mt-2">
            <button data-testid="resources-prev" onClick={resPage.prev}>Prev</button>
            <span style={{margin:"0 8px"}}>Page {resPage.page} / {resPage.totalPages}</span>
            <button data-testid="resources-next" onClick={resPage.next}>Next</button>
          </div>
        </div>
      </section>

      <section className="grid mt-4">
        <form className="card" onSubmit={createRequest} data-testid="create-request-form">
          <h3 className="mb-2 font-semibold">Create Request</h3>
          <label htmlFor="req-name">Name</label>
          <input id="req-name" data-testid="request-name-input" value={reqForm.name} onChange={(e) => setReqForm(v => ({ ...v, name: e.target.value }))} required />
          <label htmlFor="req-demand" className="mt-2">Demand</label>
          <input id="req-demand" data-testid="request-demand-input" type="number" step="0.01" value={reqForm.demand} onChange={(e) => setReqForm(v => ({ ...v, demand: e.target.value }))} required />
          <div className="mt-3">
            <button type="submit" data-testid="create-request-submit">Add Request</button>
          </div>
        </form>

        <div className="card" data-testid="requests-table">
          <h3 className="mb-2 font-semibold">Requests</h3>
          <Table
            columns={[{key:'name',label:'Name'},{key:'demand',label:'Demand'}]}
            rows={reqPage.pageRows}
            sortKey={reqSort.sortKey}
            sortDir={reqSort.sortDir}
            onSort={reqSort.onSort}
            testId="requests-table"
          />
          <div className="mt-2">
            <button data-testid="requests-prev" onClick={reqPage.prev}>Prev</button>
            <span style={{margin:"0 8px"}}>Page {reqPage.page} / {reqPage.totalPages}</span>
            <button data-testid="requests-next" onClick={reqPage.next}>Next</button>
          </div>
        </div>
      </section>

      <section className="grid mt-4">
        <div className="card" data-testid="branches-table">
          <h3 className="mb-2 font-semibold">Branches</h3>
          <Table
            columns={[{key:'name',label:'Name'},{key:'address',label:'Address'},{key:'id',label:'ID'}]}
            rows={branchPage.pageRows}
            sortKey={branchSort.sortKey}
            sortDir={branchSort.sortDir}
            onSort={branchSort.onSort}
            testId="branches-table"
          />
          <div className="mt-2">
            <button data-testid="branches-prev" onClick={branchPage.prev}>Prev</button>
            <span style={{margin:"0 8px"}}>Page {branchPage.page} / {branchPage.totalPages}</span>
            <button data-testid="branches-next" onClick={branchPage.next}>Next</button>
          </div>
        </div>
        <form className="card" onSubmit={createBranch} data-testid="create-branch-form">
          <h3 className="mb-2 font-semibold">Create Branch</h3>
          <label>Name</label>
          <input data-testid="branch-name-input" value={branchForm.name} onChange={(e)=>setBranchForm(v=>({...v,name:e.target.value}))} required />
          <label className="mt-2">Address</label>
          <input data-testid="branch-address-input" value={branchForm.address} onChange={(e)=>setBranchForm(v=>({...v,address:e.target.value}))} />
          <div className="mt-3"><button type="submit" data-testid="create-branch-submit">Add Branch</button></div>
        </form>
      </section>

      <section className="grid mt-4">
        <div className="card" data-testid="patrons-table">
          <h3 className="mb-2 font-semibold">Patrons</h3>
          <Table
            columns={[{key:'name',label:'Name'},{key:'email',label:'Email'},{key:'id',label:'ID'}]}
            rows={patronPage.pageRows}
            sortKey={patronSort.sortKey}
            sortDir={patronSort.sortDir}
            onSort={patronSort.onSort}
            testId="patrons-table"
          />
          <div className="mt-2">
            <button data-testid="patrons-prev" onClick={patronPage.prev}>Prev</button>
            <span style={{margin:"0 8px"}}>Page {patronPage.page} / {patronPage.totalPages}</span>
            <button data-testid="patrons-next" onClick={patronPage.next}>Next</button>
          </div>
        </div>
        <form className="card" onSubmit={createPatron} data-testid="create-patron-form">
          <h3 className="mb-2 font-semibold">Create Patron</h3>
          <label>Name</label>
          <input data-testid="patron-name-input" value={patronForm.name} onChange={(e)=>setPatronForm(v=>({...v,name:e.target.value}))} required />
          <label className="mt-2">Email</label>
          <input data-testid="patron-email-input" value={patronForm.email} onChange={(e)=>setPatronForm(v=>({...v,email:e.target.value}))} required />
          <div className="mt-3"><button type="submit" data-testid="create-patron-submit">Add Patron</button></div>
        </form>
      </section>

      <section className="grid mt-4">
        <div className="card" data-testid="items-table">
          <h3 className="mb-2 font-semibold">Items</h3>
          <Table
            columns={[{key:'title',label:'Title'},{key:'isbn',label:'ISBN'},{key:'status',label:'Status'},{key:'branch_id',label:'Branch'},{key:'id',label:'ID'}]}
            rows={itemPage.pageRows}
            sortKey={itemSort.sortKey}
            sortDir={itemSort.sortDir}
            onSort={itemSort.onSort}
            testId="items-table"
          />
          <div className="mt-2">
            <button data-testid="items-prev" onClick={itemPage.prev}>Prev</button>
            <span style={{margin:"0 8px"}}>Page {itemPage.page} / {itemPage.totalPages}</span>
            <button data-testid="items-next" onClick={itemPage.next}>Next</button>
          </div>
        </div>
        <form className="card" onSubmit={createItem} data-testid="create-item-form">
          <h3 className="mb-2 font-semibold">Create Item</h3>
          <label>Title</label>
          <input data-testid="item-title-input" value={itemForm.title} onChange={(e)=>setItemForm(v=>({...v,title:e.target.value}))} required />
          <label className="mt-2">ISBN</label>
          <input data-testid="item-isbn-input" value={itemForm.isbn} onChange={(e)=>setItemForm(v=>({...v,isbn:e.target.value}))} />
          <label className="mt-2">Branch</label>
          <select data-testid="item-branch-select" value={itemForm.branch_id} onChange={(e)=>setItemForm(v=>({...v,branch_id:e.target.value}))} required>
            <option value="">Select branch</option>
            {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <div className="mt-3"><button type="submit" data-testid="create-item-submit">Add Item</button></div>
        </form>
      </section>

      {/* Optimization sections */}
      <section className="mt-4 card" data-testid="run-optimization-section">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-semibold">Allocation Optimization</h3>
            <p className="text-sm text-gray-500">Maximize allocation subject to capacities and demands (SciPy HiGHS)</p>
          </div>
          <button onClick={runOptimization} data-testid="run-optimization-button">Run Optimization</button>
        </div>
        {job && (
          <div className="mt-3" data-testid="job-status">Job: {job.name} — <span className="badge">{job.status}</span></div>
        )}
        {result && (
          <div className="mt-3" data-testid="optimization-result">
            <div>Objective: <strong>{result.objective_value?.toFixed(4)}</strong></div>
            <div className="mt-2">
              <h4 className="font-semibold">Allocations</h4>
              <table className="table">
                <thead><tr><th>Resource</th><th>Request</th><th>Amount</th></tr></thead>
                <tbody>
                {result.allocation.map((a, idx) => (
                  <tr key={idx} data-testid={`allocation-row-${idx}`}>
                    <td>{a.resource_name}</td>
                    <td>{a.request_name}</td>
                    <td>{a.amount.toFixed(4)}</td>
                  </tr>
                ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Circulation */}
      <section className="grid mt-4">
        <form className="card" onSubmit={(e)=>{e.preventDefault(); doCheckout(e);}} data-testid="checkout-form">
          <h3 className="mb-2 font-semibold">Checkout</h3>
          <label>Item</label>
          <select data-testid="checkout-item-select" value={checkoutForm.item_id} onChange={(e)=>setCheckoutForm(v=>({...v,item_id:e.target.value}))} required>
            <option value="">Select item</option>
            {items.map(it => <option key={it.id} value={it.id}>{it.title} ({it.status})</option>)}
          </select>
          <label className="mt-2">Patron</label>
          <select data-testid="checkout-patron-select" value={checkoutForm.patron_id} onChange={(e)=>setCheckoutForm(v=>({...v,patron_id:e.target.value}))} required>
            <option value="">Select patron</option>
            {patrons.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <div className="mt-3"><button type="submit" data-testid="checkout-submit">Checkout</button></div>
        </form>

        <form className="card" onSubmit={(e)=>{e.preventDefault(); doReturn(e);}} data-testid="return-form">
          <h3 className="mb-2 font-semibold">Return</h3>
          <label>Item</label>
          <select data-testid="return-item-select" value={returnForm.item_id} onChange={(e)=>setReturnForm(v=>({...v,item_id:e.target.value}))} required>
            <option value="">Select item</option>
            {items.map(it => <option key={it.id} value={it.id}>{it.title}</option>)}
          </select>
          <div className="mt-3"><button type="submit" data-testid="return-submit">Return</button></div>
        </form>
      </section>

      <section className="grid mt-4">
        <form className="card" onSubmit={(e)=>{e.preventDefault(); placeHold(e);}} data-testid="hold-form">
          <h3 className="mb-2 font-semibold">Place Hold</h3>
          <label>Item</label>
          <select data-testid="hold-item-select" value={holdForm.item_id} onChange={(e)=>setHoldForm(v=>({...v,item_id:e.target.value}))} required>
            <option value="">Select item</option>
            {items.map(it => <option key={it.id} value={it.id}>{it.title}</option>)}
          </select>
          <label className="mt-2">Patron</label>
          <select data-testid="hold-patron-select" value={holdForm.patron_id} onChange={(e)=>setHoldForm(v=>({...v,patron_id:e.target.value}))} required>
            <option value="">Select patron</option>
            {patrons.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <div className="mt-3"><button type="submit" data-testid="hold-submit">Place Hold</button></div>
        </form>

        <div className="card" data-testid="holds-table">
          <h3 className="mb-2 font-semibold">Holds</h3>
          <div className="text-sm text-gray-500">Use filters via API if needed.</div>
        </div>
      </section>

      {/* Reports */}
      <section className="card mt-4" data-testid="reports-section">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-semibold">Reports</h3>
            <p className="text-sm text-gray-500">Overdue, fines total, popular items</p>
          </div>
          <button onClick={loadReports} data-testid="load-reports-button">Load Reports</button>
        </div>
        <div className="mt-3">
          <div className="mb-2"><strong>Total Fines:</strong> {reports.fines ? `$${Number(reports.fines.total_fines || 0).toFixed(2)}` : "—"}</div>
          <div className="grid">
            <div className="card">
              <h4 className="font-semibold">Overdue Loans</h4>
              <div className="text-sm">Count: {reports.overdue?.length || 0}</div>
            </div>
            <div className="card">
              <h4 className="font-semibold">Popular Items</h4>
              <table className="table"><thead><tr><th>Title</th><th>ISBN</th><th>Count</th></tr></thead>
                <tbody>{reports.popular?.map((p, i)=>(<tr key={i}><td>{p.title}</td><td>{p.isbn}</td><td>{p.count}</td></tr>))}</tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* Rebalancing Optimization */}
      <section className="card mt-4" data-testid="rebalance-section">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-semibold">Inter-Branch Rebalancing</h3>
            <p className="text-sm text-gray-500">Minimize transfers to match demand weights for a SKU</p>
          </div>
        </div>
        <div className="grid mt-2">
          <div className="card">
            <label>SKU Key</label>
            <input data-testid="rebalance-sku-key" value={rebalance.sku_key} onChange={(e)=>setRebalance(r=>({...r,sku_key:e.target.value}))} />
            <label className="mt-2">SKU Value</label>
            <input data-testid="rebalance-sku-value" value={rebalance.sku_value} onChange={(e)=>setRebalance(r=>({...r,sku_value:e.target.value}))} />
            <label className="mt-2">Demand Weights (per branch)</label>
            <div>
              {branches.map(b => (
                <div key={b.id} className="mt-1">
                  <span>{b.name}</span>
                  <input style={{ marginLeft: 8, width: 100 }} data-testid={`rebalance-weight-${b.id}`} type="number" step="0.1" value={rebalance.demand_weights[b.id] ?? 0} onChange={(e)=>setRebalance(r=>({...r, demand_weights: {...r.demand_weights, [b.id]: Number(e.target.value)}}))} />
                </div>
              ))}
            </div>
            <div className="mt-3">
              <button onClick={runRebalance} data-testid="rebalance-run-button">Compute Transfers</button>
            </div>
          </div>
          <div className="card">
            <h4 className="font-semibold">Transfers</h4>
            {rebalanceOut ? (
              <table className="table" data-testid="rebalance-results-table"><thead><tr><th>From</th><th>To</th><th>Copies</th></tr></thead>
                <tbody>{rebalanceOut.transfers?.map((t,i)=>(<tr key={i}><td>{t.from_branch}</td><td>{t.to_branch}</td><td>{t.copies.toFixed(2)}</td></tr>))}</tbody>
              </table>
            ) : (
              <div className="text-sm text-gray-500">No results yet</div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export default App;