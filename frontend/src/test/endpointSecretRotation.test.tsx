// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EndpointDetailDrawer } from '../components/EndpointDetailDrawer'
import type { Endpoint, EndpointSecretRotationResult } from '../types'
import * as formatters from '../utils/formatters'

const endpoint = { id: 'endpoint-1', url: 'https://hooks.example.test', active: true } as Endpoint
const rotated: EndpointSecretRotationResult = {
  id: endpoint.id,
  url: endpoint.url,
  secret: 'one-time-secret-value',
  gracePeriodSeconds: 3600,
  secretRotatedAt: '2026-12-03T00:00:00.000Z',
  previousSecretExpiresAt: '2026-12-03T01:00:00.000Z',
}

describe('endpoint secret rotation UI', () => {
  afterEach(cleanup)

  it('shows the rotated secret once, supports copy, and clears it when closed', async () => {
    vi.spyOn(formatters, 'copyToClipboard').mockResolvedValue(true)
    const onRotateSecret = vi.fn().mockResolvedValue(rotated)
    const { rerender } = render(<EndpointDetailDrawer isOpen onClose={() => {}} endpoint={endpoint} onEdit={() => {}} onTest={() => {}} onToggle={() => {}} canRotateSecret onRotateSecret={onRotateSecret} />)

    fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }))
    expect(await screen.findByText(rotated.secret)).toBeTruthy()
    expect(screen.getByText(/Previous secret expires:/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy secret' }))
    await waitFor(() => expect(formatters.copyToClipboard).toHaveBeenCalledWith(rotated.secret))

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }))
    rerender(<EndpointDetailDrawer isOpen={false} onClose={() => {}} endpoint={endpoint} onEdit={() => {}} onTest={() => {}} onToggle={() => {}} canRotateSecret onRotateSecret={onRotateSecret} />)
    rerender(<EndpointDetailDrawer isOpen onClose={() => {}} endpoint={endpoint} onEdit={() => {}} onTest={() => {}} onToggle={() => {}} canRotateSecret onRotateSecret={onRotateSecret} />)
    expect(screen.queryByText(rotated.secret)).toBeNull()
  })

  it('shows a generic error and no secret if the rotation request fails', async () => {
    const onRotateSecret = vi.fn().mockRejectedValue(new Error('sensitive server detail'))
    render(<EndpointDetailDrawer isOpen onClose={() => {}} endpoint={endpoint} onEdit={() => {}} onTest={() => {}} onToggle={() => {}} canRotateSecret onRotateSecret={onRotateSecret} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Secret rotation failed')
    expect(screen.queryByText('sensitive server detail')).toBeNull()
  })
})
