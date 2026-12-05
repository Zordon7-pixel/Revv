import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Runs before application imports. All rendered pages are inert mocks; no API/provider loads.
await vi.hoisted(async () => {
  const deny = () => { throw new Error('Guard tests forbid network egress') }
  for (const module of ['node:http', 'node:https']) {
    const transport = (await import(module)).default
    transport.request = transport.get = deny
  }
  ;(await import('node:net')).default.Socket.prototype.connect = deny
  ;(await import('node:tls')).default.connect = deny
  globalThis.fetch = deny
  globalThis.XMLHttpRequest = class { open() { deny() } send() { deny() } }
  globalThis.WebSocket = class { constructor() { deny() } }
})

import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import App from '../App'

vi.mock('../components/Layout', async () => {
  const { Link, Outlet } = await import('react-router-dom')
  return { default: () => <><Link to="/ros">Open repair orders</Link><Outlet /></> }
})
vi.mock('../contexts/LanguageContext', () => ({ LanguageProvider: ({ children }) => children }))
vi.mock('../contexts/ThemeContext', () => ({ ThemeProvider: ({ children }) => children }))
vi.mock('../lib/viewport', () => ({ watchViewportProfile: () => () => {} }))
vi.mock('../lib/keyboardFocus', () => ({ installKeyboardFocusGuard: () => () => {} }))
vi.mock('../pages/Login', () => ({ default: () => <div>Login</div> }))
vi.mock('../pages/Dashboard', () => ({ default: () => <div>Dashboard</div> }))
vi.mock('../pages/RepairOrders', () => ({ default: () => <div>RepairOrders</div> }))
vi.mock('../pages/NewRepairOrder', () => ({ default: () => <div>NewRepairOrder</div> }))
vi.mock('../pages/RODetail', () => ({ default: () => <div>RODetail</div> }))
vi.mock('../pages/Customers', () => ({ default: () => <div>Customers</div> }))
vi.mock('../pages/Reports', () => ({ default: () => <div>Reports</div> }))
vi.mock('../pages/MonthlyReport', () => ({ default: () => <div>MonthlyReport</div> }))
vi.mock('../pages/Performance', () => ({ default: () => <div>Performance</div> }))
vi.mock('../pages/Settings', () => ({ default: () => <div>Settings</div> }))
vi.mock('../pages/Users', () => ({ default: () => <div>Users</div> }))
vi.mock('../pages/TimeClock', () => ({ default: () => <div>TimeClock</div> }))
vi.mock('../pages/Schedule', () => ({ default: () => <div>Schedule</div> }))
vi.mock('../pages/Register', () => ({ default: () => <div>Register</div> }))
vi.mock('../pages/ShopRegister', () => ({ default: () => <div>ShopRegister</div> }))
vi.mock('../pages/Onboarding', () => ({ default: () => <div>Onboarding</div> }))
vi.mock('../pages/ClaimPortal', () => ({ default: () => <div>ClaimPortal</div> }))
vi.mock('../pages/ResetPassword', () => ({ default: () => <div>ResetPassword</div> }))
vi.mock('../pages/Invoice', () => ({ default: () => <div>Invoice</div> }))
vi.mock('../pages/PartsOnOrder', () => ({ default: () => <div>PartsOnOrder</div> }))
vi.mock('../pages/Inventory', () => ({ default: () => <div>Inventory</div> }))
vi.mock('../pages/EstimateBuilder', () => ({ default: () => <div>EstimateBuilder</div> }))
vi.mock('../pages/TechWorkload', () => ({ default: () => <div>TechWorkload</div> }))
vi.mock('../pages/Payments', () => ({ default: () => <div>Payments</div> }))
vi.mock('../pages/TechView', () => ({ default: () => <div>TechView</div> }))
vi.mock('../pages/FloorMode', () => ({ default: () => <div>FloorMode</div> }))
vi.mock('../pages/AgreementSigning', () => ({ default: () => <div>AgreementSigning</div> }))
vi.mock('../pages/ApprovalPortal', () => ({ default: () => <div>ApprovalPortal</div> }))
vi.mock('../pages/BookAppointment', () => ({ default: () => <div>BookAppointment</div> }))
vi.mock('../pages/Appointments', () => ({ default: () => <div>Appointments</div> }))
vi.mock('../pages/SuperAdminLogin', () => ({ default: () => <div>SuperAdminLogin</div> }))
vi.mock('../pages/SuperAdminDashboard', () => ({ default: () => <div>SuperAdminDashboard</div> }))
vi.mock('../pages/TrackPortal', () => ({ default: () => <div>TrackPortal</div> }))
vi.mock('../pages/ShopProfile', () => ({ default: () => <div>ShopProfile</div> }))
vi.mock('../pages/ADASCalibration', () => ({ default: () => <div>ADASCalibration</div> }))
vi.mock('../pages/VehicleDiagnostics', () => ({ default: () => <div>VehicleDiagnostics</div> }))
vi.mock('../pages/PublicEstimateRequest', () => ({ default: () => <div>PublicEstimateRequest</div> }))
vi.mock('../pages/EstimateRequests', () => ({ default: () => <div>EstimateRequests</div> }))
vi.mock('../pages/JobCosting', () => ({ default: () => <div>JobCosting</div> }))
vi.mock('../pages/Goals', () => ({ default: () => <div>Goals</div> }))
vi.mock('../pages/OwnerKpis', () => ({ default: () => <div>OwnerKpis</div> }))
vi.mock('../pages/Landing', () => ({ default: () => <div>Landing</div> }))
vi.mock('../pages/InspectionEditor', () => ({ default: () => <div>InspectionEditor</div> }))
vi.mock('../pages/InspectionPublic', () => ({ default: () => <div>InspectionPublic</div> }))
vi.mock('../pages/Terms', () => ({ default: () => <div>Terms</div> }))
vi.mock('../pages/Privacy', () => ({ default: () => <div>Privacy</div> }))
vi.mock('../pages/SmsTerms', () => ({ default: () => <div>SmsTerms</div> }))
vi.mock('../pages/ReviewSubmit', () => ({ default: () => <div>ReviewSubmit</div> }))
vi.mock('../pages/Reviews', () => ({ default: () => <div>Reviews</div> }))
vi.mock('../pages/StorageHold', () => ({ default: () => <div>StorageHold</div> }))
vi.mock('../pages/LeadsDashboard', () => ({ default: () => <div>LeadsDashboard</div> }))

const issuedAt = 1_800_000_000
const now = () => issuedAt + 10
const roles = ['owner', 'admin', 'assistant', 'staff', 'employee', 'technician', 'customer', 'superadmin', 'unknown']
function payload(role = 'owner', overrides = {}) {
  return { id: 'synthetic-user', shop_id: 'synthetic-shop', jti: 'synthetic-jti', role, iat: issuedAt, exp: issuedAt + 3600, ...overrides }
}
function encode(value) { return `header.${btoa(JSON.stringify(value))}.synthetic-signature` }
function open(path, value = payload()) {
  if (value !== null) localStorage.setItem('sc_token', typeof value === 'string' ? value : encode(value))
  window.history.replaceState({}, '', path)
  return render(<App />)
}
beforeEach(() => {
  localStorage.clear()
  vi.spyOn(Date, 'now').mockReturnValue(now() * 1000)
})
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

for (const role of roles) it(`${role} staff page access`, () => {
  open('/dashboard', payload(role))
  const expected = ['customer', 'unknown'].includes(role) ? 'Login' : role === 'superadmin' ? 'SuperAdminLogin' : 'Dashboard'
  expect(screen.getByText(expected)).toBeInTheDocument()
})
const malformed = [
  ['no token', null], ['invalid encoding', 'broken.token.value'], ['missing signature', 'header.eyJyb2xlIjoib3duZXIifQ.'],
  ['extra segment', `${encode(payload())}.extra`], ['null payload', encode(null)], ['array payload', encode(['owner'])],
  ['string payload', encode('owner')], ['empty payload', {}], ['missing id', payload('owner', { id: undefined })],
  ['numeric id', payload('owner', { id: 1 })], ['blank id', payload('owner', { id: ' ' })],
  ['missing jti', payload('owner', { jti: undefined })], ['missing tenant', payload('owner', { shop_id: undefined })],
  ['null tenant', payload('owner', { shop_id: null })], ['missing iat', payload('owner', { iat: undefined })],
  ['fractional iat', payload('owner', { iat: now() - 0.5 })],
  ['missing expiry', payload('owner', { exp: undefined })], ['expired', payload('owner', { exp: now() - 1 })],
  ['fractional expiry', payload('owner', { exp: now() + 50.5 })], ['expiry before issue', payload('owner', { exp: now() - 20 })],
  ['missing role', payload(undefined, { role: undefined })], ['object customer link', payload('owner', { customer_id: {} })],
  ['bad support marker', payload('owner', { support_impersonation: 'true', impersonated_by: 'support' })],
  ['orphan support actor', payload('owner', { impersonated_by: 'support' })],
  ['object role', payload({})], ['constructor role', payload('constructor')], ['prototype role', payload('__proto__')],
]

for (const claim of ['iat', 'exp', 'nbf']) {
  for (const value of [null, '1800000000', {}, [], true, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    malformed.push([`${claim} invalid shape ${JSON.stringify(value)}`, payload('owner', { [claim]: value })])
  }
  // JSON numeric overflow decodes to nonfinite values without JSON.stringify coercing them to null.
  for (const literal of ['1e400', '-1e400']) {
    const json = JSON.stringify(payload('owner', { [claim]: 'NONFINITE' })).replace('"NONFINITE"', literal)
    malformed.push([`${claim} nonfinite ${literal}`, `header.${btoa(json)}.synthetic-signature`])
  }
}
for (const iat of [0, -1]) malformed.push([`nonpositive iat ${iat}`, payload('owner', { iat })])
malformed.push(['expiry equals issuance', payload('owner', { exp: issuedAt })])
for (const [label, value] of malformed) it(`rejects ${label} before staff page renders`, () => {
  open('/dashboard', value)
  expect(screen.getByText('Login')).toBeInTheDocument()
  expect(screen.queryByText('Dashboard')).not.toBeInTheDocument()
})
const routes = [
  ['/team', 'Users', ['owner', 'admin']],
  ['/payments', 'Payments', ['owner', 'admin', 'assistant']],
  ['/settings', 'Settings', ['owner', 'admin']],
  ['/tech', 'TechView', ['technician', 'employee', 'staff']],
  ['/owner-kpis', 'OwnerKpis', ['owner', 'admin', 'superadmin']],
]
for (const [path, page, admitted] of routes) for (const role of roles) it(`${role} explicit guard for ${path}`, () => {
  open(path, payload(role))
  const expected = admitted.includes(role) ? page : ['customer', 'unknown'].includes(role) ? 'Login' : role === 'superadmin' ? 'SuperAdminLogin' : 'Dashboard'
  expect(screen.getByText(expected)).toBeInTheDocument()
  if (expected !== page) expect(screen.queryByText(page)).not.toBeInTheDocument()
})
it('preserves superadmin routing with the separate superadmin token', () => {
  localStorage.setItem('superadmin_token', encode(payload('superadmin', { shop_id: null })))
  open('/dashboard', payload('superadmin', { shop_id: null }))
  expect(screen.getByText('SuperAdminDashboard')).toBeInTheDocument()
})
it('preserves superadmin owner KPI access without a tenant', () => {
  open('/owner-kpis', payload('superadmin', { shop_id: null }))
  expect(screen.getByText('OwnerKpis')).toBeInTheDocument()
})
it('preserves account-bound support impersonation routing', () => {
  open('/dashboard', payload('assistant', { support_impersonation: true, impersonated_by: 'support-actor' }))
  expect(screen.getByText('Dashboard')).toBeInTheDocument()
})
for (const [path, page] of [
  ['/track/synthetic', 'TrackPortal'], ['/approve/synthetic', 'ApprovalPortal'], ['/sign', 'AgreementSigning'],
  ['/book', 'BookAppointment'], ['/estimate-request', 'PublicEstimateRequest'], ['/claim/synthetic', 'ClaimPortal'],
  ['/invoice/synthetic', 'Invoice'], ['/inspection/synthetic', 'InspectionPublic'], ['/login', 'Login'],
]) for (const role of [null, 'customer', 'unknown']) it(`public ${path} remains accessible for ${role || 'anonymous'}`, () => {
  open(path, role ? payload(role) : null)
  expect(screen.getByText(page)).toBeInTheDocument()
})

it('required role cannot be inherited from Object.prototype', () => {
  const bearer = encode(payload('owner', { role: undefined }))
  Object.defineProperty(Object.prototype, 'role', { value: 'owner', configurable: true, writable: true })
  try {
    open('/dashboard', bearer)
    expect(screen.getByText('Login')).toBeInTheDocument()
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument()
  } finally { delete Object.prototype.role }
})

// Claims are fixed at server issuance; ONLY the browser clock moves. Real timers stay active.
for (const offset of [-1, -2, -10, -120, 0, 120]) {
  for (const withNbf of [false, true]) {
    it(`admits issued claims at browser offset ${offset}s, nbf ${withNbf ? 'issuance' : 'absent'}, through navigation/remount`, () => {
      const claims = payload('owner', withNbf ? { nbf: issuedAt } : {})
      Date.now.mockReturnValue((issuedAt + offset) * 1000)
      const view = open('/dashboard', claims)
      expect(screen.getByText('Dashboard')).toBeInTheDocument()
      expect(screen.queryByText('Login')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('link', { name: 'Open repair orders' }))
      expect(window.location.pathname).toBe('/ros')
      expect(screen.getByText('RepairOrders')).toBeInTheDocument()
      view.unmount()
      render(<App />)
      expect(window.location.pathname).toBe('/ros')
      expect(screen.getByText('RepairOrders')).toBeInTheDocument()
      expect(screen.queryByText('Login')).not.toBeInTheDocument()
    })
  }
}
for (const offset of [3600, 3601]) it(`denies browser clock at/past expiry (${offset}s)`, () => {
  Date.now.mockReturnValue((issuedAt + offset) * 1000)
  open('/dashboard', payload())
  expect(screen.getByText('Login')).toBeInTheDocument()
  expect(screen.queryByText('Dashboard')).not.toBeInTheDocument()
})
