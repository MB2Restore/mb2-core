import React, { useState, useEffect, useRef } from 'react';
import './App.css';
import './components/WorkOrders.css';
import IntakeForm from './components/IntakeForm';
import JobList from './components/JobList';
import TimeTracking from './components/TimeTracking';
import JobDetail from './components/JobDetail';
import Login from './components/Login';
import UserManagement from './components/UserManagement';
import Receipts from './components/Receipts';
import BillingStatements from './components/BillingStatements';
import ChangeOrders from './components/ChangeOrders';
import WorkOrders from './components/WorkOrders';
import MyDay from './components/MyDay';
import Texting from './components/Texting';
import TimeOffReport from './components/TimeOffReport';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:5000';

// Work-order texts link to "<site>/?myday". Remember it so it survives the login screen.
const cameFromText = (() => {
  try { return new URLSearchParams(window.location.search).has('myday'); } catch (e) { return false; }
})();

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('mb2_token') || '');
  const [currentUser, setCurrentUser] = useState(() => {
    const stored = localStorage.getItem('mb2_user');
    return stored ? JSON.parse(stored) : null;
  });
  const [authChecked, setAuthChecked] = useState(false);

  const initialView = (u) => (u && u.role === 'field' ? 'myday' : (cameFromText ? 'workorders' : 'jobs'));
  const [view, setView] = useState(() => initialView(currentUser));
  const [jobs, setJobs] = useState([]);
  const [selectedJob, setSelectedJob] = useState(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  // Sub-tabs (UI_Roadmap.md): Time & Receipts, Billing, Admin
  const [timeSub, setTimeSub] = useState('time');
  const [billingSub, setBillingSub] = useState('statements');
  const [adminSub, setAdminSub] = useState('users');
  const [timeJobId, setTimeJobId] = useState('');      // preselected job when "Log time" comes from a work order
  const [timeKey, setTimeKey] = useState(0);
  const returnView = useRef('jobs');                    // where "Back" from a job goes

  const isAdmin = currentUser?.role === 'admin';
  const isOffice = currentUser?.role === 'office';
  const isField = currentUser?.role === 'field';
  const hasFullAccess = isAdmin || isOffice;

  useEffect(() => {
    if (cameFromText) { try { window.history.replaceState(null, '', window.location.pathname); } catch (e) { /* ignore */ } }
  }, []);

  useEffect(() => {
    const validate = async () => {
      if (!token) {
        setAuthChecked(true);
        return;
      }
      try {
        const res = await fetch(`${API_URL}/api/auth/me`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (res.ok) {
          const data = await res.json();
          setCurrentUser(data.user);
          localStorage.setItem('mb2_user', JSON.stringify(data.user));
        } else {
          handleLogout();
        }
      } catch (e) {
        // Backend unreachable - keep stored session so offline refresh doesn't boot the user.
      } finally {
        setAuthChecked(true);
      }
    };
    validate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back-button handling: if the user is on a job detail and presses Back,
  // return to where they came from rather than leaving the app. Always keep a
  // history entry in place so the first Back press has somewhere to land.
  useEffect(() => {
    const onPop = () => {
      setView(v => (v === 'detail' ? returnView.current : v));
      window.history.pushState({ view: 'app' }, '');
    };
    window.history.pushState({ view: 'app' }, '');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const handleLogin = (newToken, user) => {
    setToken(newToken);
    setCurrentUser(user);
    localStorage.setItem('mb2_token', newToken);
    localStorage.setItem('mb2_user', JSON.stringify(user));
    setView(initialView(user));
  };

  const handleLogout = () => {
    setToken('');
    setCurrentUser(null);
    localStorage.removeItem('mb2_token');
    localStorage.removeItem('mb2_user');
    setView('jobs');
  };

  const fetchJobs = async () => {
    try {
      setLoading(true);
      const response = await fetch(`${API_URL}/api/jobs`);
      const data = await response.json();
      setJobs(data);
      return data;
    } catch (error) {
      console.error('Error fetching jobs:', error);
      setMessage('Error loading jobs');
      return [];
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (currentUser) fetchJobs();
  }, [currentUser]);

  const go = (v) => { setView(v); };

  const handleJobCreated = () => {
    fetchJobs();
    setMessage('Job created successfully!');
    setTimeout(() => setMessage(''), 3000);
    setView('jobs');
  };

  const handleViewJob = (job) => {
    returnView.current = view === 'detail' ? returnView.current : view;
    setSelectedJob(job);
    setView('detail');
    window.history.pushState({ view: 'detail' }, '');
  };

  // Open a job by id (from a work order). Refreshes the list if the job isn't loaded yet.
  const openJobById = async (jobId) => {
    let job = jobs.find(j => j.id === jobId);
    if (!job) job = (await fetchJobs()).find(j => j.id === jobId);
    if (job) handleViewJob(job);
  };

  const handleBackToList = () => {
    setView(returnView.current || (isField ? 'myday' : 'jobs'));
    fetchJobs();
  };

  const handleJobDeleted = (deletedId) => {
    setJobs(prev => prev.filter(j => j.id !== deletedId));
    setMessage('Job deleted');
    setTimeout(() => setMessage(''), 3000);
    setView('jobs');
    fetchJobs();
  };

  // "Log your time for this job?" → Time with the job picked.
  const logTimeFor = (jobId) => {
    setTimeJobId(jobId || '');
    setTimeKey(k => k + 1);
    setTimeSub('time');
    setView(isField ? 'tracking' : 'timereceipts');
  };

  if (!authChecked) {
    return (
      <div className="app-loading">Loading...</div>
    );
  }

  if (!currentUser) {
    return <Login apiUrl={API_URL} onLogin={handleLogin} />;
  }

  const roleLabel = { admin: 'Admin', office: 'Office', field: 'Field Staff' }[currentUser.role] || currentUser.role;

  const NavBtn = ({ id, label, active, onClick }) => (
    <button className={`nav-btn ${active ? 'active' : ''}`} onClick={onClick || (() => go(id))}>{label}</button>
  );
  const SubTabs = ({ tabs, value, onChange }) => (
    <div className="subtabs" role="tablist">
      {tabs.map(([k, label]) => (
        <button key={k} role="tab" aria-selected={value === k} className={`subtab ${value === k ? 'on' : ''}`} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );

  // Field nav: My Day · Jobs · Time · Receipts (Jobs so the crew can add notes — DJ, Dec 1). Office/Admin: Jobs · Work Orders · Time & Receipts · Billing · Admin.
  const officeOn = (v) => view === v || (v === 'jobs' && (view === 'detail' ? returnView.current === 'jobs' : view === 'intake'));

  return (
    <div className={`app ${isField ? 'field-mode' : ''}`}>
      <header className="app-header">
        <div className="header-content">
          <img
            src="/mb2core-horizontal.png"
            alt="MB2 Core"
            className="header-logo"
          />
          <p className="subtitle">One Platform. One Team. One <span className="accent">MB2</span>.</p>
        </div>
        <div className="header-user">
          <span className="user-greeting">
            {currentUser.name} <span className="user-role-pill">{roleLabel}</span>
          </span>
          <button className="logout-btn" onClick={handleLogout}>Log out</button>
        </div>
      </header>

      <nav className="app-nav">
        {isField ? (
          <>
            <NavBtn id="myday" label="My Day" active={view === 'myday' || (view === 'detail' && returnView.current === 'myday')} />
            <NavBtn id="jobs" label="Jobs" active={view === 'jobs' || (view === 'detail' && returnView.current === 'jobs')} onClick={() => { go('jobs'); fetchJobs(); }} />
            <NavBtn id="tracking" label="Time" active={view === 'tracking'} onClick={() => { setTimeJobId(''); go('tracking'); }} />
            <NavBtn id="receipts" label="Receipts" active={view === 'receipts'} />
          </>
        ) : (
          <>
            <NavBtn id="jobs" label="Jobs" active={officeOn('jobs')} onClick={() => { go('jobs'); fetchJobs(); }} />
            <NavBtn id="workorders" label="Work Orders" active={officeOn('workorders')} onClick={() => { go('workorders'); fetchJobs(); }} />
            <NavBtn id="timereceipts" label="Time & Receipts" active={officeOn('timereceipts')} onClick={() => { setTimeJobId(''); go('timereceipts'); }} />
            <NavBtn id="billing" label="Billing" active={officeOn('billing')} onClick={() => { go('billing'); fetchJobs(); }} />
            {isAdmin && <NavBtn id="admin" label="Admin" active={officeOn('admin')} />}
          </>
        )}
      </nav>

      {message && <div className="message">{message}</div>}

      <main className="app-main">
        {/* ---------- Field ---------- */}
        {isField && view === 'myday' && (
          <MyDay apiUrl={API_URL} token={token} currentUser={currentUser}
            onLogTime={logTimeFor} onAddReceipt={() => go('receipts')} onOpenJob={openJobById} />
        )}
        {isField && view === 'jobs' && (
          <JobList jobs={jobs} loading={loading} onViewJob={handleViewJob} currentUser={currentUser} token={token} apiUrl={API_URL} />
        )}
        {isField && view === 'tracking' && (
          <TimeTracking key={timeKey} jobs={jobs} apiUrl={API_URL} currentUser={currentUser} token={token} initialJobId={timeJobId} />
        )}
        {isField && view === 'receipts' && (
          <Receipts jobs={jobs} apiUrl={API_URL} currentUser={currentUser} token={token} />
        )}

        {/* ---------- Office / Admin ---------- */}
        {hasFullAccess && view === 'intake' && (
          <>
            <button className="back-btn" onClick={() => go('jobs')}>← Back to Jobs</button>
            <IntakeForm onJobCreated={handleJobCreated} apiUrl={API_URL} currentUser={currentUser} />
          </>
        )}

        {hasFullAccess && view === 'jobs' && (
          <>
            <div className="app-page-actions">
              <button className="new-job-btn" onClick={() => go('intake')}>+ New Job</button>
            </div>
            <JobList jobs={jobs} loading={loading} onViewJob={handleViewJob} currentUser={currentUser} token={token} apiUrl={API_URL} />
          </>
        )}

        {hasFullAccess && view === 'workorders' && (
          <WorkOrders jobs={jobs} apiUrl={API_URL} token={token} currentUser={currentUser} onOpenJob={openJobById} />
        )}

        {hasFullAccess && view === 'timereceipts' && (
          <>
            <SubTabs tabs={[['time', 'Time'], ['receipts', 'Receipts'], ['timeoff', 'Time Off']]} value={timeSub} onChange={setTimeSub} />
            {timeSub === 'time' && <TimeTracking key={timeKey} jobs={jobs} apiUrl={API_URL} currentUser={currentUser} token={token} initialJobId={timeJobId} />}
            {timeSub === 'receipts' && <Receipts jobs={jobs} apiUrl={API_URL} currentUser={currentUser} token={token} />}
            {timeSub === 'timeoff' && <TimeOffReport apiUrl={API_URL} token={token} />}
          </>
        )}

        {hasFullAccess && view === 'billing' && (
          <>
            <SubTabs tabs={[['statements', 'Billing Statements'], ['changeorders', 'Change Orders']]} value={billingSub} onChange={setBillingSub} />
            {billingSub === 'statements'
              ? <BillingStatements jobs={jobs} apiUrl={API_URL} token={token} currentUser={currentUser} />
              : <ChangeOrders jobs={jobs} apiUrl={API_URL} token={token} />}
          </>
        )}

        {isAdmin && view === 'admin' && (
          <>
            <SubTabs tabs={[['users', 'Users'], ['texting', 'Texting']]} value={adminSub} onChange={setAdminSub} />
            {adminSub === 'users'
              ? <UserManagement apiUrl={API_URL} token={token} currentUser={currentUser} />
              : <Texting apiUrl={API_URL} token={token} />}
          </>
        )}

        {/* ---------- Job detail (everyone) ---------- */}
        {view === 'detail' && selectedJob && (
          <JobDetail key={selectedJob.id} job={selectedJob} jobs={jobs} apiUrl={API_URL} onBack={handleBackToList} currentUser={currentUser}
            token={token} onDeleted={handleJobDeleted} onLogTime={logTimeFor}
            initialTab={returnView.current === 'myday' || returnView.current === 'workorders' ? 'workorders' : (isField ? 'notes' : 'overview')}
            onOpenBilling={() => { setBillingSub('statements'); go('billing'); }} />
        )}
      </main>
    </div>
  );
}

export default App;
