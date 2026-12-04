import React, { useState, useEffect } from 'react'
import { Menu, Plus, Send, Search, MoreVertical, Bell, LogOut, Settings as SettingsIcon } from 'lucide-react'
import { ModeToggle } from '../components/ModeToggle'
import { Button } from '../components/ui/Button'
import { useLocation, Link, useNavigate } from 'react-router-dom'
import { useNotifications } from '../context/NotificationContext'
import { NotificationPanel } from '../components/NotificationPanel'
import { useAuth } from '../context/AuthContext'

interface HeaderProps {
  onOpenMobileMenu: () => void
  onOpenSendEvent: () => void
  onOpenAddEndpoint: () => void
  onOpenSearch: () => void
}

export const Header: React.FC<HeaderProps> = ({
  onOpenMobileMenu,
  onOpenSendEvent,
  onOpenAddEndpoint,
  onOpenSearch,
}) => {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, currentWorkspace, logout } = useAuth()
  const { unreadCount, isPanelOpen, setIsPanelOpen, togglePanel } = useNotifications()
  const [mobileOverflowOpen, setMobileOverflowOpen] = useState(false)
  const [userMenuOpen, setUserMenuOpen] = useState(false)

  const handleLogout = async () => {
    setUserMenuOpen(false)
    setMobileOverflowOpen(false)
    await logout()
    navigate('/login')
  }

  // Close mobile overflow menu and user menu on Escape key press
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (mobileOverflowOpen) setMobileOverflowOpen(false)
        if (userMenuOpen) setUserMenuOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [mobileOverflowOpen, userMenuOpen])

  const getPageSectionAndTitle = (pathname: string) => {
    switch (pathname) {
      case '/':
        return { section: 'Workspace', title: 'Overview' }
      case '/endpoints':
        return { section: 'Workspace', title: 'Endpoints' }
      case '/templates':
        return { section: 'Workspace', title: 'Templates' }
      case '/endpoint-testing':
        return { section: 'Workspace', title: 'Endpoint Testing' }
      case '/events':
        return { section: 'Workspace', title: 'Events' }
      case '/deliveries':
        return { section: 'Workspace', title: 'Deliveries' }
      case '/scheduled-deliveries':
        return { section: 'Operations', title: 'Scheduled Deliveries' }
      case '/dead-letters':
        return { section: 'Operations', title: 'Dead Letter Queue' }
      case '/replay':
        return { section: 'Operations', title: 'Replay Queue' }
      case '/monitoring':
        return { section: 'Operations', title: 'System Monitoring' }
      case '/analytics':
        return { section: 'Insights', title: 'Analytics' }
      case '/settings':
        return { section: 'Preferences', title: 'Settings' }
      default:
        return { section: 'HookForge', title: 'Dashboard' }
    }
  }

  const { section, title } = getPageSectionAndTitle(location.pathname)
  const isEndpointsPage = location.pathname === '/endpoints'

  return (
    <header className="h-16 bg-white border-b border-[#E2E8F0] px-3 sm:px-4 lg:px-6 flex items-center justify-between gap-2 sm:gap-4 sticky top-0 z-30">
      {/* Left: Mobile/Tablet Drawer Trigger & Breadcrumbs */}
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        <button
          onClick={onOpenMobileMenu}
          className="lg:hidden p-2 text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] rounded-lg cursor-pointer shrink-0 transition-colors"
          aria-label="Open navigation menu"
        >
          <Menu className="w-5 h-5" />
        </button>

        {/* Desktop & Tablet Breadcrumbs (Hidden on small mobile) */}
        <nav aria-label="Breadcrumb" className="hidden sm:flex items-center gap-1.5 text-xs text-[#64748B] min-w-0">
          <span className="font-medium text-[#64748B] shrink-0">HookForge</span>
          <span className="text-[#CBD5E1] shrink-0">/</span>
          <span className="font-medium text-[#64748B] hidden lg:inline shrink-0">{section}</span>
          <span className="text-[#CBD5E1] hidden lg:inline shrink-0">/</span>
          <span className="font-semibold text-[#0F172A] truncate">{title}</span>
        </nav>

        {/* Mobile Page Title */}
        <span className="sm:hidden font-bold text-sm text-[#0F172A] truncate">
          {title}
        </span>
      </div>

      {/* Middle: Global Search Trigger (Desktop & Tablet) */}
      <div className="hidden md:flex items-center flex-1 max-w-[180px] lg:max-w-xs mx-2 xl:mx-4 min-w-0">
        <button
          type="button"
          onClick={onOpenSearch}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-[#64748B] bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg hover:border-[#CBD5E1] hover:bg-white transition-all cursor-pointer text-left"
          title="Search endpoints, events, deliveries (⌘K / Ctrl+K)"
          aria-label="Open search dialog"
        >
          <Search className="w-3.5 h-3.5 text-[#64748B] shrink-0" />
          <span className="flex-1 truncate">Quick search...</span>
          <kbd className="hidden lg:inline-block px-1.5 py-0.5 text-3xs font-semibold bg-white text-[#64748B] border border-[#E2E8F0] rounded shadow-2xs">
            ⌘K
          </kbd>
        </button>
      </div>

      {/* Right Desktop & Tablet: Actions, Mode Toggle, and Developer Profile */}
      <div className="hidden md:flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        {/* Quick Send Event Action */}
        <Button
          variant="outline"
          size="sm"
          onClick={onOpenSendEvent}
          leftIcon={<Send className="w-3.5 h-3.5 text-[#64748B]" />}
          className="inline-flex text-xs px-2 sm:px-2.5 py-1.5"
          title="Send test webhook event"
        >
          <span className="hidden lg:inline">Send Event</span>
          <span className="lg:hidden">Send</span>
        </Button>

        {/* Quick Add Endpoint Action (Hidden on Endpoints page to eliminate duplicate action) */}
        {!isEndpointsPage && (
          <Button
            variant="primary"
            size="sm"
            onClick={onOpenAddEndpoint}
            leftIcon={<Plus className="w-3.5 h-3.5" />}
            className="inline-flex text-xs px-2 sm:px-2.5 py-1.5"
            title="Register webhook endpoint"
          >
            <span className="hidden lg:inline">Add Endpoint</span>
            <span className="lg:hidden">Add</span>
          </Button>
        )}

        <div className="h-4 w-px bg-[#E2E8F0] mx-0.5" />

        {/* In-App Notifications Bell */}
        <button
          type="button"
          onClick={togglePanel}
          className="relative p-2 text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] rounded-lg transition-colors cursor-pointer"
          aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
          aria-expanded={isPanelOpen}
          title={unreadCount > 0 ? `${unreadCount} unread notifications` : 'Notifications'}
        >
          <Bell className="w-4 h-4 text-[#64748B]" />
          {unreadCount > 0 && (
            <span className="absolute top-1 right-1 flex items-center justify-center min-w-[16px] h-4 px-1 text-4xs font-bold text-white bg-[#DC2626] rounded-full shadow-2xs border-2 border-white leading-none">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>

        {/* Live / Demo Mode Switcher */}
        <ModeToggle />

        {/* User Profile Avatar & Dropdown */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setUserMenuOpen((prev) => !prev)}
            className="w-8 h-8 rounded-full bg-[#F0FDFA] text-[#0F766E] border border-[#CCFBF1] hover:border-[#0F766E] flex items-center justify-center font-bold text-xs select-none shadow-2xs shrink-0 cursor-pointer transition-colors"
            title={user ? `${user.fullName} (${currentWorkspace?.name || 'Workspace'})` : 'Developer Workspace'}
            aria-label="User Account Menu"
            aria-expanded={userMenuOpen}
          >
            {user?.fullName
              ? user.fullName
                  .split(' ')
                  .map((n) => n[0])
                  .join('')
                  .substring(0, 2)
                  .toUpperCase()
              : 'DEV'}
          </button>

          {userMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setUserMenuOpen(false)}
                aria-hidden="true"
              />
              <div className="absolute right-0 top-10 z-50 w-64 bg-white border border-[#E2E8F0] rounded-xl shadow-xl py-2 px-3 text-xs space-y-2">
                <div className="border-b border-[#E2E8F0] pb-2">
                  <p className="font-bold text-[#0F172A] truncate">{user?.fullName || 'Developer Admin'}</p>
                  <p className="text-2xs text-[#64748B] truncate">{user?.email || 'developer@hookforge.dev'}</p>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <span className="text-3xs font-semibold px-2 py-0.5 rounded-full bg-[#F0FDFA] text-[#0F766E] border border-[#CCFBF1]">
                      {currentWorkspace?.name || 'Default Workspace'}
                    </span>
                    {currentWorkspace?.role && (
                      <span className="text-3xs font-semibold px-1.5 py-0.5 rounded-md bg-[#F8FAFC] text-[#64748B]">
                        {currentWorkspace.role}
                      </span>
                    )}
                  </div>
                </div>

                <div className="space-y-1">
                  <Link
                    to="/settings"
                    onClick={() => setUserMenuOpen(false)}
                    className="flex items-center gap-2 px-2 py-1.5 rounded-lg text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] transition-colors"
                  >
                    <SettingsIcon className="w-3.5 h-3.5" />
                    <span>Workspace Settings</span>
                  </Link>

                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-[#DC2626] hover:bg-red-50 transition-colors cursor-pointer text-left"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Right Mobile: Compact Search, Primary Add Button, and Overflow Menu */}
      <div className="flex md:hidden items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={onOpenSearch}
          className="p-2 text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] rounded-lg transition-colors cursor-pointer"
          title="Search (⌘K)"
          aria-label="Open search"
        >
          <Search className="w-4 h-4" />
        </button>

        {!isEndpointsPage ? (
          <button
            type="button"
            onClick={onOpenAddEndpoint}
            className="p-2 rounded-lg bg-[#0F766E] text-white hover:bg-[#0D655E] transition-colors cursor-pointer shadow-xs flex items-center justify-center"
            title="Add Endpoint"
            aria-label="Add Endpoint"
          >
            <Plus className="w-4 h-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onOpenSendEvent}
            className="p-2 rounded-lg bg-[#0F766E] text-white hover:bg-[#0D655E] transition-colors cursor-pointer shadow-xs flex items-center justify-center"
            title="Send Test Event"
            aria-label="Send Test Event"
          >
            <Send className="w-4 h-4" />
          </button>
        )}

        {/* Mobile Notification Bell */}
        <button
          type="button"
          onClick={togglePanel}
          className="relative p-2 text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] rounded-lg transition-colors cursor-pointer"
          aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
          aria-expanded={isPanelOpen}
          title={unreadCount > 0 ? `${unreadCount} unread notifications` : 'Notifications'}
        >
          <Bell className="w-4 h-4 text-[#64748B]" />
          {unreadCount > 0 && (
            <span className="absolute top-1 right-1 flex items-center justify-center min-w-[16px] h-4 px-1 text-4xs font-bold text-white bg-[#DC2626] rounded-full shadow-2xs border-2 border-white leading-none">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setMobileOverflowOpen((prev) => !prev)}
            className="p-2 text-[#64748B] hover:text-[#0F172A] hover:bg-[#F8FAFC] rounded-lg transition-colors cursor-pointer"
            aria-label="More actions and settings"
            aria-expanded={mobileOverflowOpen}
          >
            <MoreVertical className="w-4 h-4" />
          </button>

          {mobileOverflowOpen && (
            <>
              {/* Backdrop */}
              <div
                className="fixed inset-0 z-40 bg-black/20"
                onClick={() => setMobileOverflowOpen(false)}
                aria-hidden="true"
              />
              {/* Dropdown Menu */}
              <div
                className="absolute right-0 top-full mt-2 z-50 w-64 max-w-[calc(100vw-24px)] bg-white rounded-xl shadow-xl border border-[#E2E8F0] p-3 space-y-3 animate-fade-in text-xs text-left"
                onClick={(e) => e.stopPropagation()}
              >
                {/* Header info */}
                <div className="flex items-center justify-between pb-2 border-b border-[#E2E8F0]">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-6 h-6 rounded-full bg-[#F0FDFA] text-[#0F766E] border border-[#CCFBF1] flex items-center justify-center font-bold text-2xs shrink-0">
                      {(user?.fullName || 'HF')
                        .split(' ')
                        .map((part) => part[0])
                        .join('')
                        .substring(0, 2)
                        .toUpperCase()}
                    </div>
                    <span className="font-semibold text-[#0F172A] truncate">
                      {currentWorkspace?.name || user?.fullName || 'Developer Workspace'}
                    </span>
                  </div>
                </div>

                {/* Mode switch */}
                <div className="space-y-1.5">
                  <span className="text-3xs font-semibold text-[#64748B] uppercase tracking-wider block">
                    Operation Mode
                  </span>
                  <div className="overflow-x-auto">
                    <ModeToggle showStatusBadge={false} />
                  </div>
                </div>

                {/* Quick Actions */}
                <div className="space-y-1 pt-1 border-t border-[#E2E8F0]">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOverflowOpen(false)
                      togglePanel()
                    }}
                    className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg hover:bg-[#F8FAFC] text-[#0F172A] font-medium transition-colors cursor-pointer text-left"
                  >
                    <div className="flex items-center gap-2">
                      <Bell className="w-3.5 h-3.5 text-[#0F766E] shrink-0" />
                      <span>Notifications</span>
                    </div>
                    {unreadCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full text-4xs font-bold bg-[#DC2626] text-white">
                        {unreadCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOverflowOpen(false)
                      onOpenSendEvent()
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg hover:bg-[#F8FAFC] text-[#0F172A] font-medium transition-colors cursor-pointer text-left"
                  >
                    <Send className="w-3.5 h-3.5 text-[#0F766E] shrink-0" />
                    <span>Send Test Event</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOverflowOpen(false)
                      onOpenAddEndpoint()
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg hover:bg-[#F8FAFC] text-[#0F172A] font-medium transition-colors cursor-pointer text-left"
                  >
                    <Plus className="w-3.5 h-3.5 text-[#0F766E] shrink-0" />
                    <span>Add Webhook Endpoint</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg hover:bg-red-50 text-[#DC2626] font-medium transition-colors cursor-pointer text-left"
                  >
                    <LogOut className="w-3.5 h-3.5 shrink-0" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* In-App Notification Panel Dropdown */}
      {isPanelOpen && <NotificationPanel onClose={() => setIsPanelOpen(false)} />}
    </header>
  )
}
