// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { Button } from '../components/ui/Button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '../components/ui/Card'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TableEmpty, TableLoading } from '../components/ui/Table'
import { Modal } from '../components/ui/Modal'
import { ErrorState } from '../components/ui/ErrorState'
import { LoadingState, LoadingSpinner } from '../components/ui/LoadingState'
import { EmptyState } from '../components/ui/EmptyState'
import { Badge } from '../components/ui/Badge'

describe('HookForge 2.0 Design System Components (Vani Workstream: Task 1)', () => {
  afterEach(() => {
    cleanup()
  })

  describe('Button Component', () => {
    it('renders all defined SaaS button variants with correct design tokens', () => {
      const { rerender } = render(<Button variant="primary">Primary Action</Button>)
      const primaryBtn = screen.getByRole('button', { name: 'Primary Action' })
      expect(primaryBtn.className).toContain('bg-[#0F766E]')

      rerender(<Button variant="secondary">Secondary Action</Button>)
      const secondaryBtn = screen.getByRole('button', { name: 'Secondary Action' })
      expect(secondaryBtn.className).toContain('bg-[#14B8A6]')

      rerender(<Button variant="outline">Outline Action</Button>)
      const outlineBtn = screen.getByRole('button', { name: 'Outline Action' })
      expect(outlineBtn.className).toContain('border-[#E2E8F0]')

      rerender(<Button variant="danger">Danger Action</Button>)
      const dangerBtn = screen.getByRole('button', { name: 'Danger Action' })
      expect(dangerBtn.className).toContain('bg-[#DC2626]')

      rerender(<Button variant="ghost">Ghost Action</Button>)
      const ghostBtn = screen.getByRole('button', { name: 'Ghost Action' })
      expect(ghostBtn.className).toContain('bg-transparent')
    })

    it('renders loading spinner and disables button when isLoading is true', () => {
      const onClick = vi.fn()
      render(<Button isLoading onClick={onClick}>Submit Form</Button>)
      const btn = screen.getByRole('button', { name: /submit form/i })
      expect(btn.hasAttribute('disabled')).toBe(true)
      fireEvent.click(btn)
      expect(onClick).not.toHaveBeenCalled()
    })
  })

  describe('Card Component System', () => {
    it('renders full card layout with header, title, description, content and footer', () => {
      render(
        <Card className="custom-card">
          <CardHeader>
            <CardTitle>Webhook Metrics</CardTitle>
            <CardDescription>Overview of recent delivery traffic</CardDescription>
          </CardHeader>
          <CardContent>
            <p>1,250 successful deliveries</p>
          </CardContent>
          <CardFooter>
            <Button size="sm">View Details</Button>
          </CardFooter>
        </Card>
      )

      expect(screen.getByText('Webhook Metrics')).toBeDefined()
      expect(screen.getByText('Overview of recent delivery traffic')).toBeDefined()
      expect(screen.getByText('1,250 successful deliveries')).toBeDefined()
      expect(screen.getByRole('button', { name: 'View Details' })).toBeDefined()
    })
  })

  describe('Table Component System', () => {
    it('renders table headers and rows with standard styling', () => {
      render(
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Endpoint</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Success Rate</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>https://api.hookforge.dev/webhook</TableCell>
              <TableCell>Active</TableCell>
              <TableCell>99.9%</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      )

      expect(screen.getByText('Endpoint')).toBeDefined()
      expect(screen.getByText('https://api.hookforge.dev/webhook')).toBeDefined()
      expect(screen.getByText('99.9%')).toBeDefined()
    })

    it('renders TableEmpty state with custom action and description', () => {
      render(
        <Table>
          <TableBody>
            <TableEmpty
              colSpan={3}
              title="No Endpoints Found"
              description="Register your first endpoint to start receiving events."
              action={<Button size="sm">Register Endpoint</Button>}
            />
          </TableBody>
        </Table>
      )

      expect(screen.getByText('No Endpoints Found')).toBeDefined()
      expect(screen.getByText('Register your first endpoint to start receiving events.')).toBeDefined()
      expect(screen.getByRole('button', { name: 'Register Endpoint' })).toBeDefined()
    })

    it('renders TableLoading state with spinner', () => {
      render(
        <Table>
          <TableBody>
            <TableLoading colSpan={3} label="Fetching deliveries..." rows={3} />
          </TableBody>
        </Table>
      )

      expect(screen.getByText('Fetching deliveries...')).toBeDefined()
    })
  })

  describe('Modal Component', () => {
    it('renders modal content and triggers onClose on escape', () => {
      const onClose = vi.fn()
      render(
        <Modal isOpen={true} onClose={onClose} title="Configure Endpoint" description="Set webhook URL and rate limits">
          <div>Modal Body Form</div>
        </Modal>
      )

      expect(screen.getByText('Configure Endpoint')).toBeDefined()
      expect(screen.getByText('Set webhook URL and rate limits')).toBeDefined()
      expect(screen.getByText('Modal Body Form')).toBeDefined()

      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  describe('ErrorState Component', () => {
    it('renders error message and handles retry action', () => {
      const onRetry = vi.fn()
      render(
        <ErrorState
          title="Network Connection Error"
          message="Failed to connect to the HookForge dispatch engine."
          onRetry={onRetry}
        />
      )

      expect(screen.getByText('Network Connection Error')).toBeDefined()
      expect(screen.getByText('Failed to connect to the HookForge dispatch engine.')).toBeDefined()

      const retryBtn = screen.getByRole('button', { name: 'Try Again' })
      fireEvent.click(retryBtn)
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('renders compact error banner format', () => {
      const onRetry = vi.fn()
      render(
        <ErrorState
          compact
          title="Redis Offline"
          message="Falling back to memory cache"
          onRetry={onRetry}
        />
      )

      expect(screen.getByText('Redis Offline:')).toBeDefined()
      expect(screen.getByText('Falling back to memory cache')).toBeDefined()
      const retryBtn = screen.getByRole('button', { name: /retry/i })
      fireEvent.click(retryBtn)
      expect(onRetry).toHaveBeenCalledTimes(1)
    })
  })

  describe('LoadingState Component', () => {
    it('renders loading state with spinner and custom description', () => {
      render(
        <LoadingState
          message="Loading Delivery Analytics"
          description="Aggregating metrics across all registered endpoints..."
        />
      )

      expect(screen.getByText('Loading Delivery Analytics')).toBeDefined()
      expect(screen.getByText('Aggregating metrics across all registered endpoints...')).toBeDefined()
    })

    it('renders standalone LoadingSpinner with teal color styling', () => {
      render(<LoadingSpinner size="lg" />)
      const spinner = screen.getByLabelText('Loading')
      expect(spinner.getAttribute('class')).toContain('text-[#0F766E]')
    })
  })

  describe('EmptyState Component', () => {
    it('renders clean SaaS empty state with action CTA', () => {
      const onAction = vi.fn()
      render(
        <EmptyState
          title="No Webhook Events"
          description="Your queue has processed all received webhook events."
          action={<Button size="sm" onClick={onAction}>Send Test Event</Button>}
        />
      )

      expect(screen.getByText('No Webhook Events')).toBeDefined()
      expect(screen.getByText('Your queue has processed all received webhook events.')).toBeDefined()

      const actionBtn = screen.getByRole('button', { name: 'Send Test Event' })
      fireEvent.click(actionBtn)
      expect(onAction).toHaveBeenCalledTimes(1)
    })
  })

  describe('Badge Component', () => {
    it('renders all semantic badge variants with dot indicators', () => {
      const { rerender } = render(<Badge variant="success" dot>DELIVERED</Badge>)
      expect(screen.getByText('DELIVERED')).toBeDefined()

      rerender(<Badge variant="danger" dot>FAILED</Badge>)
      expect(screen.getByText('FAILED')).toBeDefined()

      rerender(<Badge variant="warning" dot>RETRYING</Badge>)
      expect(screen.getByText('RETRYING')).toBeDefined()

      rerender(<Badge variant="info" dot>PROCESSING</Badge>)
      expect(screen.getByText('PROCESSING')).toBeDefined()
    })
  })
})
