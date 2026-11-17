import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Science,
  Save,
  Edit,
  CheckCircle,
  Delete,
  Add,
  CalendarMonth,
  ContentCopy,
  Check,
  MoreVert,
  Autorenew,
  Archive,
  Unarchive,
  Inventory2,
  Close,
} from '@mui/icons-material'
import { getHabits, deleteAllUserHabits, saveHabits, archiveHabit, unarchiveHabit, getArchivedHabits } from '../services/habitService'
import { getActiveEnrollment, getCompletedEnrollments, getChallengeHabitLog, getEffectiveWeek, markCelebrationSeen } from '../services/challengeService'
import { getChallengeBySlug } from '../data/challengeConfig'
import ChallengeCelebrationModal from '../components/ChallengeCelebrationModal'
import { getCurrentWeekNumber } from '../utils/weekCalculator' // Still used for pilot timeline display
import { formatDaysDisplay, convertShortToFullDays } from '../utils/formatDays'
import { getCurrentUser, getProfile } from '../services/authService'
import { getAllTrackingConfigs, disableTracking, saveTrackingConfig, getAiSuggestion, renameHabitTracking } from '../services/trackingService'
import { METRIC_UNITS } from '../constants/metricUnits'
import WeeklyTracker from '../components/WeeklyTracker'
import { Toggle, ToggleButtonGroup, Select } from '@summit/design-system'

export default function Habits() {
  const navigate = useNavigate()
  const [habits, setHabits] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [editingHabitIndex, setEditingHabitIndex] = useState(null)
  const [weekNumber, setWeekNumber] = useState(1)
  const [dayCommitments, setDayCommitments] = useState({})
  const [timePreferences, setTimePreferences] = useState({})
  const [deleteModal, setDeleteModal] = useState({ isOpen: false, habitIndex: null, habitName: '' })
  const [userTimezone, setUserTimezone] = useState('America/Chicago')
  const [copied, setCopied] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [editedHabitNames, setEditedHabitNames] = useState({})
  const [trackingConfigs, setTrackingConfigs] = useState({})
  const [togglingTracking, setTogglingTracking] = useState(null) // habitName being toggled
  const [customUnitInputs, setCustomUnitInputs] = useState({}) // Local state for custom unit typing
  const [activeEnrollment, setActiveEnrollment] = useState(null)
  const [challengeHabitLog, setChallengeHabitLog] = useState([])
  const [archiveModal, setArchiveModal] = useState({ isOpen: false, habitIndex: null, habitName: '' })
  const [showArchived, setShowArchived] = useState(false)
  const [archivedHabits, setArchivedHabits] = useState([])
  const [archivedLoading, setArchivedLoading] = useState(false)
  const [celebrationEnrollment, setCelebrationEnrollment] = useState(null)
  const [celebrationHabitLog, setCelebrationHabitLog] = useState([])

  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const dayMap = {
    'Mon': 1,
    'Tue': 2,
    'Wed': 3,
    'Thu': 4,
    'Fri': 5,
    'Sat': 6,
    'Sun': 0
  }

  const timeOfDayOptions = [
    { label: 'Early Morning (6-8am)', value: 'early-morning', hour: 6 },
    { label: 'Mid-Morning (8-10am)', value: 'mid-morning', hour: 8 },
    { label: 'Lunch Time (12-1pm)', value: 'lunch', hour: 12 },
    { label: 'Early Afternoon (1-3pm)', value: 'early-afternoon', hour: 13 },
    { label: 'Afternoon (3-5pm)', value: 'afternoon', hour: 15 },
    { label: 'After Work (5-7pm)', value: 'after-work', hour: 17 },
    { label: 'Before Bedtime (9-10pm)', value: 'bedtime', hour: 21 }
  ]

  // A stored reminder_time maps to a preset slot only when it's exactly that slot's
  // hour. Anything else (e.g. 10:45 set over SMS) is kept as `custom:HH:MM:SS` so the
  // page shows the real time and saving doesn't snap it back to a preset.
  const CUSTOM_PREFIX = 'custom:'
  const slotFromTime = (time) => {
    if (!time) return 'mid-morning'
    const [h = '0', m = '0', s = '0'] = time.split(':')
    const normalized = `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s.padStart(2, '0')}`
    const preset = timeOfDayOptions.find(
      opt => `${String(opt.hour).padStart(2, '0')}:00:00` === normalized
    )
    return preset ? preset.value : `${CUSTOM_PREFIX}${normalized}`
  }
  const timeFromSlot = (slot) => {
    if (slot?.startsWith(CUSTOM_PREFIX)) return slot.slice(CUSTOM_PREFIX.length)
    const opt = timeOfDayOptions.find(o => o.value === slot) || timeOfDayOptions[1]
    return `${String(opt.hour).padStart(2, '0')}:00:00`
  }
  const labelForSlot = (slot) => {
    if (slot?.startsWith(CUSTOM_PREFIX)) {
      const [h, m] = slot.slice(CUSTOM_PREFIX.length).split(':').map(Number)
      const period = h >= 12 ? 'pm' : 'am'
      const h12 = h % 12 === 0 ? 12 : h % 12
      return `${h12}:${String(m).padStart(2, '0')}${period}`
    }
    return timeOfDayOptions.find(opt => opt.value === slot)?.label || 'Not set'
  }

  // Store userId in ref so loadHabits/loadTrackingConfigs can reuse it
  const userIdRef = useRef(null)

  const loadTrackingConfigs = async (userId = null) => {
    const uid = userId || userIdRef.current
    const { success, data } = await getAllTrackingConfigs(uid)
    if (success && data) {
      const configMap = {}
      data.forEach(config => {
        configMap[config.habit_name] = config
      })
      setTrackingConfigs(configMap)
    }
  }

  const loadHabits = async (userId = null) => {
    setLoading(true)
    const week = getCurrentWeekNumber()
    setWeekNumber(week)

    const uid = userId || userIdRef.current
    const { success, data } = await getHabits(uid)
    if (success && data && data.length > 0) {
      setHabits(data)

      // Group habits by habit name and extract day/time info
      const habitGroups = {}
      const dayCommits = {}
      const timePrefs = {}

      data.forEach(habit => {
        if (!habitGroups[habit.habit_name]) {
          habitGroups[habit.habit_name] = []
        }
        habitGroups[habit.habit_name].push(habit)
      })

      // Convert to format for display
      Object.entries(habitGroups).forEach(([habitName, habitList], index) => {
        const selectedDays = habitList.map(h => {
          const dayName = Object.keys(dayMap).find(key => dayMap[key] === h.day_of_week)
          return dayName
        }).filter(Boolean)

        dayCommits[index] = selectedDays

        // Get time preference from first habit (keeps non-preset times as custom)
        timePrefs[index] = slotFromTime(habitList[0]?.reminder_time || habitList[0]?.time_of_day)
      })

      setDayCommitments(dayCommits)
      setTimePreferences(timePrefs)
    }
    setLoading(false)
  }

  useEffect(() => {
    const loadAllData = async () => {
      setLoading(true)

      // Get user first (single auth call)
      const { success: userSuccess, user } = await getCurrentUser()
      if (!userSuccess || !user) {
        setLoading(false)
        return
      }
      const userId = user.id
      userIdRef.current = userId

      // Run all data fetches in parallel
      const [profileResult, habitsResult, configsResult, enrollResult] = await Promise.all([
        getProfile(userId),
        getHabits(userId),
        getAllTrackingConfigs(userId),
        getActiveEnrollment(userId),
      ])

      // Process profile/timezone
      if (profileResult.success && profileResult.data?.timezone) {
        setUserTimezone(profileResult.data.timezone)
      }

      // Process tracking configs
      if (configsResult.success && configsResult.data) {
        const configMap = {}
        configsResult.data.forEach(config => {
          configMap[config.habit_name] = config
        })
        setTrackingConfigs(configMap)
      }

      // Process challenge enrollment
      if (enrollResult.success && enrollResult.data) {
        setActiveEnrollment(enrollResult.data)
        const logResult = await getChallengeHabitLog(enrollResult.data.id)
        if (logResult.success) {
          setChallengeHabitLog(logResult.data)
        }
      }

      // Check for unseen challenge celebration (auto-complete may have just fired)
      if (!enrollResult.data || !enrollResult.success) {
        const completedResult = await getCompletedEnrollments(userId)
        if (completedResult.success && completedResult.data) {
          const unseen = completedResult.data.find(e => !e.celebration_seen_at)
          if (unseen) {
            setCelebrationEnrollment(unseen)
            const cLogResult = await getChallengeHabitLog(unseen.id)
            if (cLogResult.success) setCelebrationHabitLog(cLogResult.data)
          }
        }
      }

      // Process habits
      const week = getCurrentWeekNumber()
      setWeekNumber(week)

      if (habitsResult.success && habitsResult.data && habitsResult.data.length > 0) {
        const data = habitsResult.data
        setHabits(data)

        // Group habits by habit name and extract day/time info
        const habitGroups = {}
        const dayCommits = {}
        const timePrefs = {}

        data.forEach(habit => {
          if (!habitGroups[habit.habit_name]) {
            habitGroups[habit.habit_name] = []
          }
          habitGroups[habit.habit_name].push(habit)
        })

        // Convert to format for display
        Object.entries(habitGroups).forEach(([habitName, habitList], index) => {
          const selectedDays = habitList.map(h => {
            const dayName = Object.keys(dayMap).find(key => dayMap[key] === h.day_of_week)
            return dayName
          }).filter(Boolean)

          dayCommits[index] = selectedDays

          // Get time preference from first habit (keeps non-preset times as custom)
          timePrefs[index] = slotFromTime(habitList[0]?.reminder_time || habitList[0]?.time_of_day)
        })

        setDayCommitments(dayCommits)
        setTimePreferences(timePrefs)
      }
      setLoading(false)
    }

    loadAllData()
  }, [])

  const toggleDayCommitment = (habitIndex, day) => {
    setDayCommitments(prev => {
      const current = prev[habitIndex] || []
      const updated = current.includes(day)
        ? current.filter(d => d !== day)
        : [...current, day]
      return { ...prev, [habitIndex]: updated }
    })
  }

  const handleTimePreferenceChange = (habitIndex, value) => {
    setTimePreferences(prev => ({
      ...prev,
      [habitIndex]: value
    }))
  }

  const handleSaveHabit = async (habitIndex) => {
    setSaving(true)

    try {
      // Get unique habit names (before any changes)
      const habitGroups = {}
      habits.forEach(habit => {
        if (!habitGroups[habit.habit_name]) {
          habitGroups[habit.habit_name] = habit
        }
      })

      const uniqueHabitNames = Object.keys(habitGroups)

      // Check for name changes and update tracking data
      for (let index = 0; index < uniqueHabitNames.length; index++) {
        const originalHabitName = uniqueHabitNames[index]
        const newHabitName = editedHabitNames[index]

        // If the name was edited and is different, rename tracking data
        if (newHabitName && newHabitName !== originalHabitName) {
          await renameHabitTracking(originalHabitName, newHabitName)
        }
      }

      // Delete all existing habits and re-save (habits persist across weeks)
      await deleteAllUserHabits()

      // Create new habits array based on selections
      const newHabits = []
      uniqueHabitNames.forEach((originalHabitName, index) => {
        // Use edited name if available, otherwise use original
        const habitName = editedHabitNames[index] || originalHabitName
        const selectedDays = dayCommitments[index] || []
        const timeSlot = timePreferences[index] || 'mid-morning'
        const reminderTime = timeFromSlot(timeSlot)
        const challengeSlug = habitGroups[originalHabitName]?.challenge_slug

        selectedDays.forEach(day => {
          newHabits.push({
            habit_name: habitName,
            day_of_week: dayMap[day],
            reminder_time: reminderTime,
            timezone: userTimezone,
            ...(challengeSlug ? { challenge_slug: challengeSlug } : {}),
          })
        })
      })

      // Save new habits
      const { success } = await saveHabits(newHabits)

      if (success) {
        await loadHabits()
        await loadTrackingConfigs() // Reload tracking configs with new names
        setEditingHabitIndex(null)
      } else {
        alert('Failed to save habits. Please try again.')
      }
    } catch (error) {
      console.error('Error saving habits:', error)
      alert('Failed to save habits. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  const handleStartEdit = (index, habitName) => {
    setEditingHabitIndex(index)
    setEditedHabitNames(prev => ({ ...prev, [index]: habitName }))
  }

  const handleHabitNameChange = (index, newName) => {
    setEditedHabitNames(prev => ({ ...prev, [index]: newName }))
  }

  const handleCancelEdit = (habitIndex) => {
    setEditingHabitIndex(null)
    setEditedHabitNames(prev => {
      const { [habitIndex]: _, ...rest } = prev
      return rest
    })
    loadHabits() // Reload to reset changes
  }

  const openDeleteModal = (habitIndex, habitName) => {
    setDeleteModal({ isOpen: true, habitIndex, habitName })
  }

  const closeDeleteModal = () => {
    setDeleteModal({ isOpen: false, habitIndex: null, habitName: '' })
  }

  const confirmDeleteHabit = async () => {
    const { habitIndex, habitName } = deleteModal
    closeDeleteModal()
    setSaving(true)

    try {
      // Get all habits except the one being deleted
      const habitGroups = {}
      habits.forEach(habit => {
        if (!habitGroups[habit.habit_name]) {
          habitGroups[habit.habit_name] = habit
        }
      })

      const uniqueHabitNames = Object.keys(habitGroups).filter((_, idx) => idx !== habitIndex)

      // Delete all habits and re-save remaining ones
      await deleteAllUserHabits()

      // Re-save remaining habits
      if (uniqueHabitNames.length > 0) {
        const newHabits = []
        uniqueHabitNames.forEach((habitName, newIndex) => {
          // Find the original index to get the correct day/time data
          const originalIndex = Object.keys(habitGroups).indexOf(habitName)
          const selectedDays = dayCommitments[originalIndex] || []
          const timeSlot = timePreferences[originalIndex] || 'mid-morning'
          const reminderTime = timeFromSlot(timeSlot)
          const challengeSlug = habitGroups[habitName]?.[0]?.challenge_slug

          selectedDays.forEach(day => {
            newHabits.push({
              habit_name: habitName,
              day_of_week: dayMap[day],
              reminder_time: reminderTime,
              time_of_day: reminderTime,
              timezone: userTimezone,
              ...(challengeSlug ? { challenge_slug: challengeSlug } : {}),
            })
          })
        })

        await saveHabits(newHabits)
      }

      // Clear state and reload
      setDayCommitments({})
      setTimePreferences({})
      await loadHabits()
    } catch (error) {
      console.error('Error deleting habit:', error)
      alert('Failed to delete habit. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  const openArchiveModal = (habitIndex, habitName) => {
    setArchiveModal({ isOpen: true, habitIndex, habitName })
  }

  const closeArchiveModal = () => {
    setArchiveModal({ isOpen: false, habitIndex: null, habitName: '' })
  }

  const confirmArchiveHabit = async () => {
    const { habitName } = archiveModal
    closeArchiveModal()
    setSaving(true)
    try {
      const { success } = await archiveHabit(habitName)
      if (success) {
        await loadHabits()
      } else {
        alert('Failed to archive habit. Please try again.')
      }
    } catch (error) {
      console.error('Error archiving habit:', error)
      alert('Failed to archive habit. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  const loadArchivedHabits = async () => {
    setArchivedLoading(true)
    const { success, data } = await getArchivedHabits(userIdRef.current)
    if (success) {
      setArchivedHabits(data || [])
    }
    setArchivedLoading(false)
  }

  const handleShowArchived = async () => {
    setMenuOpen(false)
    await loadArchivedHabits()
    setShowArchived(true)
  }

  const handleUnarchiveHabit = async (habitName) => {
    setSaving(true)
    try {
      const { success } = await unarchiveHabit(habitName)
      if (success) {
        await loadArchivedHabits()
        await loadHabits()
      } else {
        alert('Failed to restore habit. Please try again.')
      }
    } catch (error) {
      console.error('Error unarchiving habit:', error)
      alert('Failed to restore habit. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  const handleCopyToClipboard = async () => {
    const groupedHabits = getGroupedHabits()
    
    let clipboardText = 'MY HABIT COMMITMENTS\n'
    clipboardText += '===================\n\n'
    
    groupedHabits.forEach(([habitName, habitList], index) => {
      clipboardText += `${index + 1}. ${habitName}\n`
      
      const committedDays = dayCommitments[index] || []
      if (committedDays.length > 0) {
        clipboardText += `   Days: ${committedDays.join(', ')}\n`
      }
      
      const timeSlot = timePreferences[index] || 'mid-morning'
      clipboardText += `   Time: ${labelForSlot(timeSlot)}\n`
      
      clipboardText += '\n'
    })
    
    try {
      await navigator.clipboard.writeText(clipboardText)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy:', err)
      alert('Failed to copy to clipboard')
    }
  }

  const handleReminder = () => {
    const now = new Date()
    const formatICSDate = (date) => {
      return date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
    }

    const dayNameToNumber = {
      'Sun': 0, 'Mon': 1, 'Tue': 2, 'Wed': 3, 'Thu': 4, 'Fri': 5, 'Sat': 6
    }

    const getNextDayOccurrence = (dayName, startFromDate = new Date()) => {
      const targetDay = dayNameToNumber[dayName]
      const date = new Date(startFromDate)
      const currentDay = date.getDay()
      let daysUntilTarget = targetDay - currentDay
      
      if (daysUntilTarget <= 0) {
        daysUntilTarget += 7
      }
      
      date.setDate(date.getDate() + daysUntilTarget)
      return date
    }

    const groupedHabits = getGroupedHabits()
    const events = []
    
    groupedHabits.forEach(([habitName, habitList], index) => {
      const committedDays = dayCommitments[index] || []
      const timePreference = timePreferences[index] || 'mid-morning'
      const [eventHour, eventMinute] = timeFromSlot(timePreference).split(':').map(Number)

      if (committedDays.length > 0) {
        committedDays.forEach(day => {
          const eventDate = getNextDayOccurrence(day, now)
          eventDate.setHours(eventHour, eventMinute, 0, 0)
          
          const startDate = formatICSDate(eventDate)
          const endDate = formatICSDate(new Date(eventDate.getTime() + 20 * 60 * 1000))
          
          events.push({
            uid: `${Date.now()}-${index}-${day}@healthvision.app`,
            startDate,
            endDate,
            summary: habitName,
            description: habitName.replace(/\n/g, '\\n')
          })
        })
      }
    })

    let icsContent = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Health Summit//Reminder//EN
CALSCALE:GREGORIAN
METHOD:PUBLISH
`

    events.forEach(event => {
      icsContent += `BEGIN:VEVENT
UID:${event.uid}
DTSTAMP:${formatICSDate(now)}
DTSTART:${event.startDate}
DTEND:${event.endDate}
SUMMARY:${event.summary}
DESCRIPTION:${event.description}
LOCATION:Health Summit App
STATUS:CONFIRMED
SEQUENCE:0
BEGIN:VALARM
TRIGGER:-PT15M
DESCRIPTION:Habit Reminder
ACTION:DISPLAY
END:VALARM
END:VEVENT
`
    })

    icsContent += `END:VCALENDAR`

    const blob = new Blob([icsContent.trim()], { type: 'text/calendar;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `health-summit-habits.ics`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  // Group habits by name for display
  const getGroupedHabits = () => {
    const groups = {}
    habits.forEach(habit => {
      if (!groups[habit.habit_name]) {
        groups[habit.habit_name] = []
      }
      groups[habit.habit_name].push(habit)
    })
    return Object.entries(groups)
  }

  // Toggle tracking on/off with auto AI suggestion when enabling
  const handleToggleTracking = async (habitName) => {
    const currentConfig = trackingConfigs[habitName]
    const isCurrentlyEnabled = currentConfig?.tracking_enabled

    if (isCurrentlyEnabled) {
      // Disable tracking
      setTogglingTracking(habitName)
      const { success } = await disableTracking(habitName)
      if (success) {
        setTrackingConfigs(prev => ({
          ...prev,
          [habitName]: { ...prev[habitName], tracking_enabled: false }
        }))
      }
      setTogglingTracking(null)
    } else {
      // Enable tracking - fetch AI suggestion and auto-apply
      setTogglingTracking(habitName)

      // Get AI suggestion
      const { success: aiSuccess, data: suggestion } = await getAiSuggestion(habitName)

      const config = {
        tracking_enabled: true,
        tracking_type: aiSuccess && suggestion ? suggestion.tracking_type : 'boolean',
        metric_unit: aiSuccess && suggestion?.unit ? suggestion.unit : null,
        metric_target: aiSuccess && suggestion?.suggested_target ? suggestion.suggested_target : null,
        ai_suggested_unit: aiSuccess && suggestion?.unit ? suggestion.unit : null
      }

      const { success } = await saveTrackingConfig(habitName, config)
      if (success) {
        setTrackingConfigs(prev => ({
          ...prev,
          [habitName]: { ...config, habit_name: habitName }
        }))
      }
      setTogglingTracking(null)
    }
  }

  // Update tracking type (Y/N vs Metrics)
  const handleTrackingTypeChange = async (habitName, newType) => {
    const currentConfig = trackingConfigs[habitName]
    const config = {
      ...currentConfig,
      tracking_type: newType,
      metric_unit: newType === 'metric' ? (currentConfig?.metric_unit || 'minutes') : null,
      metric_target: newType === 'metric' ? currentConfig?.metric_target : null
    }

    const { success } = await saveTrackingConfig(habitName, config)
    if (success) {
      setTrackingConfigs(prev => ({
        ...prev,
        [habitName]: { ...config, habit_name: habitName }
      }))
    }
  }

  // Update metric unit
  const handleMetricUnitChange = async (habitName, newUnit) => {
    const currentConfig = trackingConfigs[habitName]
    const config = {
      ...currentConfig,
      metric_unit: newUnit
    }

    const { success } = await saveTrackingConfig(habitName, config)
    if (success) {
      setTrackingConfigs(prev => ({
        ...prev,
        [habitName]: { ...config, habit_name: habitName }
      }))
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-text-secondary">Loading habits...</p>
      </div>
    )
  }

  const groupedHabits = getGroupedHabits()

  return (
    <main className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h1 className="text-h1 text-summit-forest mb-2">Your Habits</h1>
          <p className="text-body text-text-secondary">
            These habits repeat each week on the days you've scheduled.
          </p>
        </div>

        {/* Overflow Menu - Only show if habits exist */}
        {groupedHabits.length > 0 && (
          <div className="relative">
            <button
              onClick={() => setMenuOpen(!menuOpen)}
              className="p-2 text-text-secondary hover:text-summit-forest hover:bg-summit-mint rounded-lg transition"
              title="More actions"
            >
              <MoreVert className="w-5 h-5" />
            </button>

            {menuOpen && (
              <>
                <div
                  className="fixed inset-0 z-10"
                  onClick={() => setMenuOpen(false)}
                />
                <div className="absolute right-0 mt-2 w-56 bg-white rounded-lg shadow-lg border border-gray-200 py-2 z-20">
                  <button
                    onClick={() => {
                      handleReminder()
                      setMenuOpen(false)
                    }}
                    className="w-full flex items-center gap-3 px-4 py-2 text-left text-summit-forest hover:bg-summit-mint transition"
                  >
                    <CalendarMonth className="w-4 h-4 text-summit-emerald" />
                    <span>Add to Calendar</span>
                  </button>
                  <button
                    onClick={() => {
                      handleCopyToClipboard()
                      setMenuOpen(false)
                    }}
                    className="w-full flex items-center gap-3 px-4 py-2 text-left text-summit-forest hover:bg-summit-mint transition"
                  >
                    {copied ? (
                      <>
                        <Check className="w-4 h-4 text-summit-emerald" />
                        <span>Copied!</span>
                      </>
                    ) : (
                      <>
                        <ContentCopy className="w-4 h-4 text-summit-emerald" />
                        <span>Copy to Clipboard</span>
                      </>
                    )}
                  </button>
                  <button
                    onClick={handleShowArchived}
                    className="w-full flex items-center gap-3 px-4 py-2 text-left text-summit-forest hover:bg-summit-mint transition"
                  >
                    <Inventory2 className="w-4 h-4 text-summit-emerald" />
                    <span>View Archive</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

        {groupedHabits.length === 0 ? (
          <div className="bg-white rounded-2xl shadow-[0_4px_12px_0_rgba(2,44,35,0.12)] p-8 text-center">
            <Science className="w-16 h-16 text-summit-sage mx-auto mb-4" />
            <h2 className="text-h2 text-summit-forest mb-2">
              No Habits Set Yet
            </h2>
            <p className="text-body text-text-secondary mb-6">
              Create your vision and build your habit plan to get started.
            </p>
            <button
              onClick={() => navigate('/vision')}
              className="px-6 py-3 bg-summit-lime hover:bg-summit-lime-dark text-summit-forest font-semibold rounded-lg transition"
            >
              Create Your Plan
            </button>
          </div>
        ) : (
          <div>
            <div className="space-y-4">
              {groupedHabits.map(([habitName, habitList], index) => {
                const committedDays = dayCommitments[index] || []
                const timeSlot = timePreferences[index] || 'mid-morning'
                const isEditing = editingHabitIndex === index

                return (
                  <div key={index} className="bg-white rounded-2xl shadow-[0_4px_12px_0_rgba(2,44,35,0.12)] p-5">
                    <div className="flex items-start justify-between mb-4">
                      {isEditing ? (
                        <textarea
                          value={editedHabitNames[index] || habitName}
                          onChange={(e) => handleHabitNameChange(index, e.target.value)}
                          className="flex-1 font-semibold text-summit-forest p-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-summit-emerald focus:border-summit-emerald resize-none mr-2"
                          rows={2}
                        />
                      ) : (
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-semibold text-summit-forest">{habitName}</p>
                            {habitList[0]?.challenge_slug && (() => {
                              const ch = getChallengeBySlug(habitList[0].challenge_slug)
                              return ch ? (
                                <span className="text-xs px-1.5 py-0.5 rounded-full bg-summit-mint text-summit-emerald border border-summit-sage font-medium">
                                  {ch.icon} {ch.title}
                                </span>
                              ) : null
                            })()}
                          </div>
                          {habitList[0]?.challenge_slug && activeEnrollment && getEffectiveWeek(activeEnrollment) === 0 && (() => {
                            const startDateStr = activeEnrollment.survey_scores?.week1StartDate
                            if (!startDateStr) return null
                            const formatted = new Date(startDateStr + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
                            return (
                              <p className="text-xs text-text-muted mt-1">Starting on {formatted}</p>
                            )
                          })()}
                        </div>
                      )}

                      {!isEditing && (
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => handleStartEdit(index, habitName)}
                            className="p-2 text-text-secondary hover:text-summit-emerald hover:bg-summit-mint rounded-lg transition"
                            title="Edit habit"
                            aria-label="Edit habit"
                          >
                            <Edit className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => openArchiveModal(index, habitName)}
                            disabled={saving}
                            className="p-2 text-text-secondary hover:text-summit-emerald hover:bg-summit-mint rounded-lg transition disabled:opacity-50"
                            title="Archive habit"
                            aria-label="Archive habit"
                          >
                            <Archive className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => openDeleteModal(index, habitName)}
                            disabled={saving}
                            className="p-2 text-text-secondary hover:text-red-600 hover:bg-red-50 rounded-lg transition disabled:opacity-50"
                            title="Delete habit"
                            aria-label="Delete habit"
                          >
                            <Delete className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing ? (
                      <>
                        <div className="mb-4 bg-summit-mint border border-summit-sage rounded-lg p-3">
                          <p className="text-sm text-summit-forest">
                            <strong>Nice!</strong> Let's lock in when you'll try this—take a quick look at your calendar and choose days that realistically work for you.
                          </p>
                        </div>

                        <div className="mb-3">
                          <label className="block text-sm font-normal text-summit-forest mb-2">
                            When will you do this?
                          </label>
                        </div>

                        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 mb-4">
                          {/* Day Commitment Chips */}
                          <div className="flex flex-wrap gap-2">
                            {days.map(day => (
                              <button
                                key={day}
                                onClick={() => toggleDayCommitment(index, day)}
                                className={`px-5 py-2 rounded-lg text-sm font-medium transition-all border ${
                                  committedDays.includes(day)
                                    ? 'bg-summit-mint text-summit-emerald border-summit-emerald'
                                    : 'bg-white text-text-secondary border-gray-300 hover:bg-summit-mint'
                                }`}
                              >
                                {day}
                              </button>
                            ))}
                          </div>

                          {/* Time of Day Selector */}
                          <div className="w-full lg:w-auto lg:flex-shrink-0">
                            <select
                              value={timeSlot}
                              onChange={(e) => handleTimePreferenceChange(index, e.target.value)}
                              className="w-full lg:min-w-[200px] px-4 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-summit-emerald focus:border-summit-emerald transition"
                            >
                              {timeSlot.startsWith(CUSTOM_PREFIX) && (
                                <option value={timeSlot}>{labelForSlot(timeSlot)}</option>
                              )}
                              {timeOfDayOptions.map(option => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        {/* Save/Cancel buttons for this habit */}
                        <div className="flex gap-2 pt-3 border-t border-gray-200">
                          <button
                            onClick={() => handleCancelEdit(index)}
                            className="flex items-center gap-2 px-4 py-2 text-text-secondary hover:text-summit-forest hover:bg-summit-mint font-medium rounded-lg border border-gray-300 transition text-sm"
                          >
                            Cancel
                          </button>
                          <button
                            onClick={() => handleSaveHabit(index)}
                            disabled={saving}
                            className="flex items-center gap-2 bg-summit-emerald hover:bg-emerald-700 disabled:bg-summit-sage disabled:cursor-not-allowed text-white font-medium px-4 py-2 rounded-lg transition-all text-sm"
                          >
                            {saving ? (
                              <>
                                <Autorenew className="w-4 h-4 animate-spin" />
                                Saving...
                              </>
                            ) : (
                              <>
                                <CheckCircle className="w-4 h-4" />
                                Save
                              </>
                            )}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-sm text-summit-forest">
                          <p className="mb-1">
                            <strong>Days:</strong> {committedDays.length > 0 ? formatDaysDisplay(convertShortToFullDays(committedDays)) : 'Not set'}
                          </p>
                          <p>
                            <strong>Time:</strong> {labelForSlot(timeSlot)}
                          </p>
                        </div>

                        {/* Track Details Section */}
                        <div className="mt-4 pt-4 border-t border-gray-200">
                          {/* Track Details Toggle Row */}
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-medium text-summit-forest">Track Details</span>
                            <Toggle
                              checked={trackingConfigs[habitName]?.tracking_enabled || false}
                              onChange={() => handleToggleTracking(habitName)}
                              disabled={togglingTracking === habitName}
                              size="xs"
                            />
                          </div>

                          {/* Expanded Tracking Controls (when enabled) */}
                          {trackingConfigs[habitName]?.tracking_enabled && (
                            <div className="mt-4 space-y-4">
                              {/* Tracking Type Segmented Button + Unit Dropdown */}
                              <div className="flex items-center gap-3">
                                {/* Y/N | Metrics Toggle Button Group */}
                                <ToggleButtonGroup
                                  options={[
                                    { value: 'boolean', label: 'Y/N' },
                                    { value: 'metric', label: 'Metrics' },
                                  ]}
                                  value={trackingConfigs[habitName].tracking_type}
                                  onChange={(value) => handleTrackingTypeChange(habitName, value)}
                                  size="sm"
                                />

                                {/* Unit Dropdown (only for metrics) */}
                                {trackingConfigs[habitName].tracking_type === 'metric' && (() => {
                                  const currentUnit = trackingConfigs[habitName].metric_unit || 'minutes'
                                  const isCustomUnit = !METRIC_UNITS.find(u => u.value === currentUnit)

                                  return (
                                    <Select
                                      value={isCustomUnit && currentUnit !== 'other' ? 'other' : currentUnit}
                                      onChange={(e) => {
                                        if (e.target.value === 'other') {
                                          setCustomUnitInputs(prev => ({ ...prev, [habitName]: '' }))
                                          handleMetricUnitChange(habitName, 'other')
                                        } else {
                                          setCustomUnitInputs(prev => {
                                            const { [habitName]: _, ...rest } = prev
                                            return rest
                                          })
                                          handleMetricUnitChange(habitName, e.target.value)
                                        }
                                      }}
                                      size="md"
                                      className="!w-auto shrink-0"
                                    >
                                      {METRIC_UNITS.map(unit => (
                                        <option key={unit.value} value={unit.value}>
                                          {unit.value}
                                        </option>
                                      ))}
                                      <option value="other">Other...</option>
                                    </Select>
                                  )
                                })()}
                              </div>

                              {/* Custom Unit Input (on its own line) */}
                              {trackingConfigs[habitName].tracking_type === 'metric' && (() => {
                                const currentUnit = trackingConfigs[habitName].metric_unit || 'minutes'
                                const isCustomUnit = !METRIC_UNITS.find(u => u.value === currentUnit)
                                const showCustomInput = currentUnit === 'other' || isCustomUnit
                                const localCustomValue = customUnitInputs[habitName]

                                return showCustomInput ? (
                                  <input
                                    type="text"
                                    value={localCustomValue !== undefined ? localCustomValue : (currentUnit === 'other' ? '' : currentUnit)}
                                    onChange={(e) => setCustomUnitInputs(prev => ({ ...prev, [habitName]: e.target.value }))}
                                    onBlur={() => {
                                      const value = customUnitInputs[habitName]
                                      if (value !== undefined && value.trim()) {
                                        handleMetricUnitChange(habitName, value.trim())
                                      }
                                      setCustomUnitInputs(prev => {
                                        const { [habitName]: _, ...rest } = prev
                                        return rest
                                      })
                                    }}
                                    placeholder="e.g., things"
                                    className="px-3 py-2 text-sm border border-gray-300 rounded-lg bg-white focus:ring-2 focus:ring-summit-emerald focus:border-summit-emerald"
                                    autoFocus
                                  />
                                ) : null
                              })()}

                              {/* Helper Text */}
                              <p className="text-xs text-text-muted">
                                {trackingConfigs[habitName].tracking_type === 'boolean'
                                  ? 'Track you did it, yes or no.'
                                  : 'Enter an amount or unit each day.'}
                              </p>

                              {/* Weekly Tracker */}
                              <WeeklyTracker
                                habitName={habitName}
                                trackingType={trackingConfigs[habitName].tracking_type}
                                metricUnit={trackingConfigs[habitName].metric_unit}
                                metricTarget={trackingConfigs[habitName].metric_target}
                              />
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )
              })}

              {/* Add New Habit Button or Limit Message */}
              {(() => {
                const personalCount = groupedHabits.filter(([, list]) => !list[0]?.challenge_slug).length
                return personalCount >= 5 ? (
                  <div className="mt-4 p-4 bg-summit-mint border border-summit-sage rounded-lg text-center">
                    <p className="text-sm text-summit-forest">
                      You've reached your limit of 5 habit experiments. Great work!
                    </p>
                  </div>
                ) : (
                  <button
                    onClick={() => navigate('/add-habit')}
                    className="w-full mt-4 p-4 border-2 border-dashed border-gray-300 hover:border-summit-emerald rounded-lg text-text-secondary hover:text-summit-emerald font-medium transition-all flex items-center justify-center gap-2 group"
                  >
                    <Add className="w-5 h-5 group-hover:scale-110 transition-transform" />
                    Add New Habit
                  </button>
                )
              })()}
            </div>
          </div>
        )}

      {/* Challenge Section */}
      {activeEnrollment ? (() => {
        const ch = getChallengeBySlug(activeEnrollment.challenge_slug)
        if (!ch) return null
        const effectiveWeek = getEffectiveWeek(activeEnrollment)
        const habitAddedThisWeek = challengeHabitLog.some(h => h.week_number === (effectiveWeek || 1))
        return (
          <div className="mt-6">
            <button
              onClick={() => navigate(`/challenges/${ch.slug}`)}
              className="w-full bg-white rounded-2xl shadow-[0_4px_12px_0_rgba(2,44,35,0.12)] p-5 text-left hover:shadow-md transition-shadow"
            >
              <div className="flex items-center gap-3 mb-3">
                <span className="text-2xl">{ch.icon}</span>
                <div className="flex-1">
                  <h3 className="font-semibold text-summit-forest">{ch.title}</h3>
                  <p className="text-sm text-text-secondary">
                    {effectiveWeek === 0 ? 'Starting Soon' : `Week ${effectiveWeek} of 4`}
                  </p>
                </div>
              </div>
              {/* Progress dots */}
              <div className="flex items-center gap-0 mb-2">
                {[1, 2, 3, 4].map((week, i) => {
                  const done = effectiveWeek > 0 && challengeHabitLog.some(h => h.week_number === week)
                  const isCurrent = effectiveWeek > 0 && week === effectiveWeek
                  return (
                    <div key={week} className="flex items-center">
                      <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold ${
                        done ? 'bg-summit-emerald text-white'
                          : isCurrent ? 'border-2 border-summit-emerald text-summit-emerald'
                          : 'border-2 border-gray-300 text-gray-400'
                      }`}>
                        {done ? '\u2713' : week}
                      </div>
                      {i < 3 && <div className={`w-6 h-0.5 ${done ? 'bg-summit-emerald' : 'bg-gray-300'}`} />}
                    </div>
                  )
                })}
              </div>
              {!habitAddedThisWeek && (
                <p className="text-xs text-summit-emerald font-medium mt-2">
                  Tap to add this week's challenge habit →
                </p>
              )}
            </button>
          </div>
        )
      })() : (
        <div className="mt-6">
          <button
            onClick={() => navigate('/challenges')}
            className="w-full bg-white rounded-2xl shadow-[0_4px_12px_0_rgba(2,44,35,0.12)] p-5 text-left hover:shadow-md transition-shadow border-2 border-dashed border-summit-sage"
          >
            <h3 className="font-semibold text-summit-forest mb-1">Try a Challenge</h3>
            <p className="text-sm text-text-secondary">
              Join a 4-week guided program to build lasting habits with research-backed focus areas.
            </p>
            <p className="text-xs text-summit-emerald font-medium mt-2">
              Browse Challenges →
            </p>
          </button>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteModal.isOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 animate-in fade-in zoom-in duration-200">
            <div className="flex items-start gap-4 mb-4">
              <div className="p-3 bg-red-100 rounded-full">
                <Delete className="w-6 h-6 text-red-600" />
              </div>
              <div className="flex-1">
                <h3 className="text-h2 text-summit-forest mb-2">
                  Delete Habit?
                </h3>
                <p className="text-body text-text-secondary">
                  Are you sure you want to delete <strong>"{deleteModal.habitName}"</strong>? This action cannot be undone.
                </p>
              </div>
            </div>

            <div className="flex gap-3 justify-end mt-6">
              <button
                onClick={closeDeleteModal}
                className="px-5 py-2.5 text-text-secondary hover:text-summit-forest hover:bg-summit-mint font-medium rounded-lg border border-gray-300 transition"
              >
                Cancel
              </button>
              <button
                onClick={confirmDeleteHabit}
                className="px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white font-medium rounded-lg transition flex items-center gap-2"
              >
                <Delete className="w-4 h-4" />
                Delete Habit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archive Confirmation Modal */}
      {archiveModal.isOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 animate-in fade-in zoom-in duration-200">
            <div className="flex items-start gap-4 mb-4">
              <div className="p-3 bg-summit-sage rounded-full">
                <Archive className="w-6 h-6 text-summit-emerald" />
              </div>
              <div className="flex-1">
                <h3 className="text-h2 text-summit-forest mb-2">
                  Archive Habit?
                </h3>
                <p className="text-body text-text-secondary">
                  <strong>"{archiveModal.habitName}"</strong> will be paused — no reminders or tracking. You can restore it anytime from the archive.
                </p>
              </div>
            </div>

            <div className="flex gap-3 justify-end mt-6">
              <button
                onClick={closeArchiveModal}
                className="px-5 py-2.5 text-text-secondary hover:text-summit-forest hover:bg-summit-mint font-medium rounded-lg border border-gray-300 transition"
              >
                Cancel
              </button>
              <button
                onClick={confirmArchiveHabit}
                className="px-5 py-2.5 bg-summit-emerald hover:bg-emerald-700 text-white font-medium rounded-lg transition flex items-center gap-2"
              >
                <Archive className="w-4 h-4" />
                Archive Habit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Archived Habits Drawer */}
      {showArchived && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full max-h-[80vh] flex flex-col animate-in fade-in zoom-in duration-200">
            <div className="flex items-center justify-between p-6 pb-4 border-b border-gray-200">
              <h3 className="text-h2 text-summit-forest">Archived Habits</h3>
              <button
                onClick={() => setShowArchived(false)}
                className="p-1 text-text-secondary hover:text-summit-forest hover:bg-summit-mint rounded-lg transition"
              >
                <Close className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 pt-4">
              {archivedLoading ? (
                <p className="text-text-secondary text-center py-8">Loading...</p>
              ) : archivedHabits.length === 0 ? (
                <div className="text-center py-8">
                  <Inventory2 className="w-12 h-12 text-summit-sage mx-auto mb-3" />
                  <p className="text-text-secondary">No archived habits yet.</p>
                  <p className="text-sm text-text-muted mt-1">
                    Habits you archive will appear here.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Group archived habits by name */}
                  {Object.entries(
                    archivedHabits.reduce((groups, habit) => {
                      if (!groups[habit.habit_name]) groups[habit.habit_name] = []
                      groups[habit.habit_name].push(habit)
                      return groups
                    }, {})
                  ).map(([habitName, habitList]) => {
                    const archivedDate = new Date(habitList[0].archived_at).toLocaleDateString('en-US', {
                      month: 'short', day: 'numeric', year: 'numeric'
                    })
                    const scheduledDays = habitList.map(h => {
                      return Object.keys(dayMap).find(key => dayMap[key] === h.day_of_week)
                    }).filter(Boolean)

                    return (
                      <div key={habitName} className="bg-gray-50 rounded-xl p-4">
                        <div className="flex items-start justify-between mb-2">
                          <div className="flex-1">
                            <p className="font-semibold text-summit-forest">{habitName}</p>
                            {habitList[0]?.challenge_slug && (() => {
                              const ch = getChallengeBySlug(habitList[0].challenge_slug)
                              return ch ? (
                                <span className="text-xs px-1.5 py-0.5 rounded-full bg-summit-mint text-summit-emerald border border-summit-sage font-medium">
                                  {ch.icon} {ch.title}
                                </span>
                              ) : null
                            })()}
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              onClick={() => handleUnarchiveHabit(habitName)}
                              disabled={saving}
                              className="p-2 text-text-secondary hover:text-summit-emerald hover:bg-summit-mint rounded-lg transition disabled:opacity-50"
                              title="Restore habit"
                              aria-label="Restore habit"
                            >
                              <Unarchive className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                        <p className="text-xs text-text-muted">
                          {scheduledDays.length > 0 ? formatDaysDisplay(convertShortToFullDays(scheduledDays)) : 'No days set'} · Archived {archivedDate}
                        </p>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {celebrationEnrollment && (
        <ChallengeCelebrationModal
          isOpen={!!celebrationEnrollment}
          onClose={async () => {
            await markCelebrationSeen(celebrationEnrollment.id)
            setCelebrationEnrollment(null)
          }}
          onViewResults={() => navigate(`/challenges/${celebrationEnrollment.challenge_slug}`)}
          challenge={getChallengeBySlug(celebrationEnrollment.challenge_slug)}
          habitLog={celebrationHabitLog}
        />
      )}
    </main>
  )
}
