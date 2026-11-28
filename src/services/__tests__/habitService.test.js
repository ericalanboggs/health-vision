import { describe, it, expect, vi, beforeEach } from 'vitest'

// Use vi.hoisted to ensure mocks are available before module loading
const { mockGetUser, mockFrom } = vi.hoisted(() => ({
  mockGetUser: vi.fn(),
  mockFrom: vi.fn()
}))

// Mock supabase
vi.mock('../../lib/supabase', () => ({
  default: {
    auth: {
      getUser: mockGetUser
    },
    from: mockFrom
  }
}))

// Mock posthog
vi.mock('../../lib/posthog', () => ({
  trackEvent: vi.fn()
}))

// Import after mocks are set up
const { saveHabits, getHabits, deleteHabit, updateHabit, hasHabits } = await import('../habitService.js')

describe('habitService', () => {
  const mockUser = { id: 'user-123' }
  const mockHabits = [
    { id: 'habit-1', habit_name: 'Exercise', day_of_week: 1, user_id: 'user-123' },
    { id: 'habit-2', habit_name: 'Meditate', day_of_week: 2, user_id: 'user-123' }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    // Reset auth mock to return a user by default
    mockGetUser.mockResolvedValue({ data: { user: mockUser } })
  })

  describe('saveHabits', () => {
    it('returns error when user is not authenticated', async () => {
      mockGetUser.mockResolvedValue({ data: { user: null } })

      const result = await saveHabits([{ habit_name: 'Test' }])

      expect(result.success).toBe(false)
      expect(result.error).toBe('User not authenticated')
    })

    it('inserts habits with correct data structure', async () => {
      const mockSelect = vi.fn().mockResolvedValue({ data: mockHabits, error: null })
      const mockInsert = vi.fn().mockReturnValue({ select: mockSelect })
      // Mock delete chain: .delete().eq().eq().eq().is('archived_at', null)
      // The final .is() filter preserves archived habits during save.
      const mockDeleteIs = vi.fn().mockResolvedValue({ error: null })
      const mockDeleteEq3 = vi.fn().mockReturnValue({ is: mockDeleteIs })
      const mockDeleteEq2 = vi.fn().mockReturnValue({ eq: mockDeleteEq3 })
      const mockDeleteEq1 = vi.fn().mockReturnValue({ eq: mockDeleteEq2 })
      const mockDelete = vi.fn().mockReturnValue({ eq: mockDeleteEq1 })
      mockFrom.mockReturnValue({ delete: mockDelete, insert: mockInsert })

      const habitsToSave = [
        { habit_name: 'Exercise', day_of_week: 1, reminder_time: '09:00' }
      ]

      const result = await saveHabits(habitsToSave)

      expect(mockFrom).toHaveBeenCalledWith('weekly_habits')
      expect(mockInsert).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            user_id: 'user-123',
            habit_name: 'Exercise',
            day_of_week: 1,
            week_number: null
          })
        ])
      )
      expect(result.success).toBe(true)
    })

    it('turns check-ins on for new habits without overriding existing settings', async () => {
      const mockSelect = vi.fn().mockResolvedValue({ data: mockHabits, error: null })
      const mockInsert = vi.fn().mockReturnValue({ select: mockSelect })
      const mockDeleteIs = vi.fn().mockResolvedValue({ error: null })
      const mockDeleteEq3 = vi.fn().mockReturnValue({ is: mockDeleteIs })
      const mockDeleteEq2 = vi.fn().mockReturnValue({ eq: mockDeleteEq3 })
      const mockDeleteEq1 = vi.fn().mockReturnValue({ eq: mockDeleteEq2 })
      const mockDelete = vi.fn().mockReturnValue({ eq: mockDeleteEq1 })
      const mockUpsert = vi.fn().mockResolvedValue({ error: null })
      mockFrom.mockReturnValue({ delete: mockDelete, insert: mockInsert, upsert: mockUpsert })

      const result = await saveHabits([
        { habit_name: 'Walk', day_of_week: 1, reminder_time: '07:00' },
        { habit_name: 'Walk', day_of_week: 3, reminder_time: '07:00' },
        { habit_name: 'Breathe', day_of_week: 1, reminder_time: '08:00', challenge_slug: 'stress-free' },
      ])

      expect(result.success).toBe(true)
      expect(mockFrom).toHaveBeenCalledWith('habit_tracking_config')
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      const [rows, options] = mockUpsert.mock.calls[0]
      expect(rows).toEqual([
        { user_id: 'user-123', habit_name: 'Walk', tracking_enabled: true, tracking_type: 'boolean' },
        { user_id: 'user-123', habit_name: 'Breathe', tracking_enabled: true, tracking_type: 'boolean', challenge_slug: 'stress-free' },
      ])
      expect(options).toEqual({ onConflict: 'user_id,habit_name', ignoreDuplicates: true })
    })

    it('still saves habits if the check-in default fails', async () => {
      const mockSelect = vi.fn().mockResolvedValue({ data: mockHabits, error: null })
      const mockInsert = vi.fn().mockReturnValue({ select: mockSelect })
      const mockDeleteIs = vi.fn().mockResolvedValue({ error: null })
      const mockDeleteEq3 = vi.fn().mockReturnValue({ is: mockDeleteIs })
      const mockDeleteEq2 = vi.fn().mockReturnValue({ eq: mockDeleteEq3 })
      const mockDeleteEq1 = vi.fn().mockReturnValue({ eq: mockDeleteEq2 })
      const mockDelete = vi.fn().mockReturnValue({ eq: mockDeleteEq1 })
      const mockUpsert = vi.fn().mockResolvedValue({ error: { message: 'boom' } })
      mockFrom.mockReturnValue({ delete: mockDelete, insert: mockInsert, upsert: mockUpsert })

      const result = await saveHabits([{ habit_name: 'Walk', day_of_week: 1 }])
      expect(result.success).toBe(true)
    })

    it('handles database errors gracefully', async () => {
      const mockError = { message: 'Database error' }
      const mockSelect = vi.fn().mockResolvedValue({ data: null, error: mockError })
      const mockInsert = vi.fn().mockReturnValue({ select: mockSelect })
      // Mock delete chain: .delete().eq().eq().eq().is('archived_at', null)
      const mockDeleteIs = vi.fn().mockResolvedValue({ error: null })
      const mockDeleteEq3 = vi.fn().mockReturnValue({ is: mockDeleteIs })
      const mockDeleteEq2 = vi.fn().mockReturnValue({ eq: mockDeleteEq3 })
      const mockDeleteEq1 = vi.fn().mockReturnValue({ eq: mockDeleteEq2 })
      const mockDelete = vi.fn().mockReturnValue({ eq: mockDeleteEq1 })
      mockFrom.mockReturnValue({ delete: mockDelete, insert: mockInsert })

      const result = await saveHabits([{ habit_name: 'Test' }])

      expect(result.success).toBe(false)
      expect(result.error).toBe(mockError)
    })
  })

  describe('getHabits', () => {
    it('fetches all habits for the current user', async () => {
      const mockOrder = vi.fn().mockResolvedValue({ data: mockHabits, error: null })
      const mockIs = vi.fn().mockReturnValue({ order: mockOrder })
      const mockEq = vi.fn().mockReturnValue({ is: mockIs })
      const mockSelect = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ select: mockSelect })

      const result = await getHabits()

      expect(mockFrom).toHaveBeenCalledWith('weekly_habits')
      expect(mockIs).toHaveBeenCalledWith('archived_at', null)
      expect(result.success).toBe(true)
      expect(result.data).toEqual(mockHabits)
    })

    it('accepts optional userId parameter', async () => {
      const customUserId = 'custom-user-456'
      const mockOrder = vi.fn().mockResolvedValue({ data: [], error: null })
      const mockIs = vi.fn().mockReturnValue({ order: mockOrder })
      const mockEq = vi.fn().mockReturnValue({ is: mockIs })
      const mockSelect = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ select: mockSelect })

      await getHabits(customUserId)

      expect(mockEq).toHaveBeenCalledWith('user_id', customUserId)
    })

    it('returns empty array when no habits found', async () => {
      const mockOrder = vi.fn().mockResolvedValue({ data: null, error: null })
      const mockIs = vi.fn().mockReturnValue({ order: mockOrder })
      const mockEq = vi.fn().mockReturnValue({ is: mockIs })
      const mockSelect = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ select: mockSelect })

      const result = await getHabits()

      expect(result.success).toBe(true)
      expect(result.data).toEqual([])
    })
  })

  describe('updateHabit', () => {
    it('updates habit with provided fields', async () => {
      const updatedHabit = { ...mockHabits[0], habit_name: 'Updated Name' }
      const mockSingle = vi.fn().mockResolvedValue({ data: updatedHabit, error: null })
      const mockSelect = vi.fn().mockReturnValue({ single: mockSingle })
      const mockEq = vi.fn().mockReturnValue({ select: mockSelect })
      const mockUpdate = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ update: mockUpdate })

      const result = await updateHabit('habit-1', { habit_name: 'Updated Name' })

      expect(mockUpdate).toHaveBeenCalledWith({ habit_name: 'Updated Name' })
      expect(mockEq).toHaveBeenCalledWith('id', 'habit-1')
      expect(result.success).toBe(true)
      expect(result.data.habit_name).toBe('Updated Name')
    })
  })

  describe('deleteHabit', () => {
    it('deletes habit by id', async () => {
      const mockEq = vi.fn().mockResolvedValue({ error: null })
      const mockDelete = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ delete: mockDelete })

      const result = await deleteHabit('habit-1')

      expect(mockFrom).toHaveBeenCalledWith('weekly_habits')
      expect(mockEq).toHaveBeenCalledWith('id', 'habit-1')
      expect(result.success).toBe(true)
    })
  })

  describe('hasHabits', () => {
    it('returns true when habits exist', async () => {
      const mockOrder = vi.fn().mockResolvedValue({ data: mockHabits, error: null })
      const mockIs = vi.fn().mockReturnValue({ order: mockOrder })
      const mockEq = vi.fn().mockReturnValue({ is: mockIs })
      const mockSelect = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ select: mockSelect })

      const result = await hasHabits()

      expect(result).toBe(true)
    })

    it('returns false when no habits exist', async () => {
      const mockOrder = vi.fn().mockResolvedValue({ data: [], error: null })
      const mockIs = vi.fn().mockReturnValue({ order: mockOrder })
      const mockEq = vi.fn().mockReturnValue({ is: mockIs })
      const mockSelect = vi.fn().mockReturnValue({ eq: mockEq })
      mockFrom.mockReturnValue({ select: mockSelect })

      const result = await hasHabits()

      expect(result).toBe(false)
    })
  })
})
