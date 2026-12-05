import { useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import Layout from './components/Layout'
import PublicOnlyRoute from './components/PublicOnlyRoute'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import RepairOrders from './pages/RepairOrders'
import NewRepairOrder from './pages/NewRepairOrder'
import RODetail from './pages/RODetail'
import Customers from './pages/Customers'
import Reports from './pages/Reports'
import MonthlyReport from './pages/MonthlyReport'
import Performance from './pages/Performance'
import Settings from './pages/Settings'
import Users from './pages/Users'
import TimeClock from './pages/TimeClock'
import Schedule from './pages/Schedule'
import Register from './pages/Register'
import ShopRegister from './pages/ShopRegister'
import Onboarding from './pages/Onboarding'
import ClaimPortal from './pages/ClaimPortal'
import ResetPassword from './pages/ResetPassword'
import Invoice from './pages/Invoice'
import PartsOnOrder from './pages/PartsOnOrder'
import Inventory from './pages/Inventory'
import EstimateBuilder from './pages/EstimateBuilder'
import TechWorkload from './pages/TechWorkload'
import Payments from './pages/Payments'
import TechView from './pages/TechView'
import FloorMode from './pages/FloorMode'
import AgreementSigning from './pages/AgreementSigning'
import ApprovalPortal from './pages/ApprovalPortal'
import BookAppointment from './pages/BookAppointment'
import Appointments from './pages/Appointments'
import SuperAdminLogin from './pages/SuperAdminLogin'
import SuperAdminDashboard from './pages/SuperAdminDashboard'
import SuperAdminRoute from './components/SuperAdminRoute'
import TrackPortal from './pages/TrackPortal'
import ShopProfile from './pages/ShopProfile'
import ADASCalibration from './pages/ADASCalibration'
import VehicleDiagnostics from './pages/VehicleDiagnostics'
import PublicEstimateRequest from './pages/PublicEstimateRequest'
import EstimateRequests from './pages/EstimateRequests'
import { LanguageProvider } from './contexts/LanguageContext'
import { ThemeProvider } from './contexts/ThemeContext'
import JobCosting from './pages/JobCosting'
import Goals from './pages/Goals'
import OwnerKpis from './pages/OwnerKpis'
import Landing from './pages/Landing'
import InspectionEditor from './pages/InspectionEditor'
import InspectionPublic from './pages/InspectionPublic'
import Terms from './pages/Terms'
import Privacy from './pages/Privacy'
import SmsTerms from './pages/SmsTerms'
import ReviewSubmit from './pages/ReviewSubmit'
import Reviews from './pages/Reviews'
import StorageHold from './pages/StorageHold'
import LeadsDashboard from './pages/LeadsDashboard'
import { getToken, getTokenPayload } from './lib/auth'
import { watchViewportProfile } from './lib/viewport'
import { installKeyboardFocusGuard } from './lib/keyboardFocus'

function PrivateRoute({ children }) {
  const location = useLocation()
  const token = getToken()
  const payload = getTokenPayload()
  const now = Math.floor(Date.now() / 1000)
  // Device clocks can lag issuance; the server remains authoritative for iat/nbf and authentication.
  const isId = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value
  if (!token || token.split('.').length !== 3 || token.split('.').some(part => !part)
    || !payload || typeof payload !== 'object' || Array.isArray(payload)
    || !['id', 'jti', 'role', 'shop_id', 'iat', 'exp'].every(key => Object.hasOwn(payload, key))
    || !isId(payload.id) || !isId(payload.jti)
    || !['owner', 'admin', 'assistant', 'staff', 'employee', 'technician', 'superadmin'].includes(payload.role)
    || !(isId(payload.shop_id) || (payload.role === 'superadmin' && payload.shop_id === null))
    || !(payload.customer_id == null || isId(payload.customer_id))
    || !(payload.support_impersonation === undefined
      ? payload.impersonated_by === undefined
      : payload.support_impersonation === true && isId(payload.impersonated_by) && payload.role !== 'superadmin')
    || (payload.nbf !== undefined && !Number.isSafeInteger(payload.nbf))
    || !Number.isSafeInteger(payload.iat) || payload.iat <= 0
    || !Number.isSafeInteger(payload.exp) || payload.exp <= now || payload.exp <= payload.iat) {
    return <Navigate to="/login" replace />
  }
  if (payload.role === 'superadmin' && location.pathname !== '/owner-kpis') return <Navigate to="/superadmin" />
  return children
}

function AdminRoute({ children }) {
  if (!getToken()) return <Navigate to="/login" />
  try {
    const role = getTokenPayload()?.role
    if (!['owner','admin'].includes(role)) return <Navigate to="/" />
  } catch {}
  return children
}

function ManagementRoute({ children }) {
  if (!getToken()) return <Navigate to="/login" />
  try {
    const role = getTokenPayload()?.role
    if (!['owner','admin','assistant'].includes(role)) return <Navigate to="/" />
  } catch {
    return <Navigate to="/" />
  }
  return children
}

function OwnerRoute({ children }) {
  if (!getToken()) return <Navigate to="/login" />
  try {
    const role = getTokenPayload()?.role
    if (!['owner', 'admin', 'superadmin'].includes(role)) return <Navigate to="/" />
  } catch {}
  return children
}

function EmployeeOnlyRoute({ children }) {
  if (!getToken()) return <Navigate to="/login" />
  try {
    const role = getTokenPayload()?.role
    if (!['technician', 'employee', 'staff'].includes(role)) return <Navigate to="/" />
  } catch {
    return <Navigate to="/" />
  }
  return children
}

function NonEmployeeRoute({ children }) {
  if (!getToken()) return <Navigate to="/login" />
  try {
    const role = getTokenPayload()?.role
    if (['employee', 'staff'].includes(role)) return <Navigate to="/ros" />
  } catch {
    return <Navigate to="/" />
  }
  return children
}

export default function App() {
  useEffect(() => {
    const stopViewport = watchViewportProfile()
    const stopKeyboardGuard = installKeyboardFocusGuard()
    return () => {
      stopViewport()
      stopKeyboardGuard()
    }
  }, [])

  return (
    <ThemeProvider>
      <LanguageProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<PublicOnlyRoute><Landing /></PublicOnlyRoute>} />
            <Route path="/login" element={<Login />} />
            <Route path="/superadmin/login" element={<SuperAdminLogin />} />
            <Route path="/superadmin" element={<SuperAdminRoute><SuperAdminDashboard /></SuperAdminRoute>} />
            <Route path="/register" element={<Register />} />
            <Route path="/shop-register" element={<ShopRegister />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/invoice/:id" element={<Invoice />} />
            <Route path="/sign" element={<AgreementSigning />} />
            <Route path="/approve/:token" element={<ApprovalPortal />} />
            <Route path="/track/:token" element={<TrackPortal />} />
            <Route path="/shop/:shopId" element={<ShopProfile />} />
            <Route path="/book" element={<BookAppointment />} />
            <Route path="/estimate-request" element={<PublicEstimateRequest />} />
            <Route path="/terms-and-conditions" element={<Terms />} />
            <Route path="/terms" element={<Navigate to="/terms-and-conditions" replace />} />
            <Route path="/privacy" element={<Privacy />} />
            <Route path="/sms-terms" element={<SmsTerms />} />
            <Route path="/review/:token" element={<ReviewSubmit />} />
            <Route path="/onboarding" element={<PrivateRoute><Onboarding /></PrivateRoute>} />
            <Route path="/claim/:token" element={<ClaimPortal />} />
            <Route path="/inspection/:inspectionId" element={<InspectionPublic />} />
            <Route element={<PrivateRoute><Layout /></PrivateRoute>}>
              <Route path="dashboard" element={<Dashboard />} />
              <Route path="ros" element={<RepairOrders />} />
              <Route path="ros/new" element={<NewRepairOrder />} />
              <Route path="parts" element={<PartsOnOrder />} />
              <Route path="parts-on-order" element={<PartsOnOrder />} />
              <Route path="inventory" element={<Inventory />} />
              <Route path="payments" element={<ManagementRoute><Payments /></ManagementRoute>} />
              <Route path="storage" element={<ManagementRoute><StorageHold /></ManagementRoute>} />
              <Route path="tech" element={<EmployeeOnlyRoute><TechView /></EmployeeOnlyRoute>} />
              <Route path="floor" element={<EmployeeOnlyRoute><FloorMode /></EmployeeOnlyRoute>} />
              <Route path="ros/:id" element={<RODetail />} />
              <Route path="estimate-builder/:roId" element={<EstimateBuilder />} />
              <Route path="ros/:id/inspection/:inspectionId" element={<InspectionEditor />} />
              <Route path="customers" element={<Customers />} />
              <Route path="timeclock" element={<TimeClock />} />
              <Route path="appointments" element={<AdminRoute><Appointments /></AdminRoute>} />
              <Route path="schedule" element={<Schedule />} />
              <Route path="reports" element={<ManagementRoute><Reports /></ManagementRoute>} />
              <Route path="workload" element={<ManagementRoute><TechWorkload /></ManagementRoute>} />
              <Route path="reviews" element={<Reviews />} />
              <Route path="monthly-report" element={<ManagementRoute><MonthlyReport /></ManagementRoute>} />
              <Route path="performance" element={<ManagementRoute><Performance /></ManagementRoute>} />
              <Route path="team" element={<AdminRoute><Users /></AdminRoute>} />
              <Route path="users" element={<AdminRoute><Users /></AdminRoute>} />
              <Route path="settings" element={<OwnerRoute><Settings /></OwnerRoute>} />
              <Route path="adas" element={<AdminRoute><ADASCalibration /></AdminRoute>} />
              <Route path="vehicle-diagnostics" element={<VehicleDiagnostics />} />
              <Route path="estimate-requests" element={<ManagementRoute><EstimateRequests /></ManagementRoute>} />
              <Route path="job-costing" element={<ManagementRoute><JobCosting /></ManagementRoute>} />
              <Route path="goals" element={<ManagementRoute><Goals /></ManagementRoute>} />
              <Route path="owner-kpis" element={<OwnerRoute><OwnerKpis /></OwnerRoute>} />
              <Route path="admin/leads" element={<AdminRoute><LeadsDashboard /></AdminRoute>} />
            </Route>
          </Routes>
        </BrowserRouter>
      </LanguageProvider>
    </ThemeProvider>
  )
}
