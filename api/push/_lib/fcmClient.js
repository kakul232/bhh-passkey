const DEFAULT_HELPLINE_PHONE = '+916900712477';
const CLINIC_ORIGIN = 'https://barmanhomoeohall.in';

function getPatientPassUrl(apt = {}) {
  const digits = String(apt.patientPhone || '').replace(/\D/g, '').slice(-10);
  return digits.length === 10
    ? `/booking/${apt.id}/${digits}`
    : `/booking/${apt.id}`;
}

/**
 * Build patient push notification copy for a given lifecycle event or timed reminder.
 */
export function buildPatientPushPayload(eventType, apt = {}) {
  const id = String(apt.id || '').trim();
  if (!id) return null;

  const date = String(apt.date || 'Today').trim();
  const timeSlot = String(apt.timeSlot || 'Scheduled Slot').trim();
  const passUrl = getPatientPassUrl(apt);

  const templates = {
    booking_created: {
      title: `Appointment Confirmed (#${id})`,
      body: `Your visit on ${date} at ${timeSlot} is booked. Show pass #${id} at reception when you arrive.`,
      url: passUrl,
      tag: `bhh-booking-${id}-patient`
    },
    slot_released: {
      title: `Slot Update (#${id})`,
      body: `The ${timeSlot} slot was opened for other patients. This consultation is still active for today. Connect with the receptionist to change the slot timing. Thank you.`,
      url: passUrl,
      tag: `bhh-slot-released-${id}-patient`,
      actions: [
        { action: 'arriving', title: 'On My Way' },
        { action: 'call', title: 'Call Reception' }
      ]
    },
    ask_to_ready: {
      title: `Please Get Ready (#${id})`,
      body: 'You are 2nd in line to see Dr. Deep Jyoti Barman. Please stay near the consultation room.',
      url: passUrl,
      tag: `bhh-ready-${id}-patient`
    },
    delayed_walkin: {
      title: `Priority Walk-in Active (#${id})`,
      body: `The ${timeSlot} slot was opened for other patients. This consultation is still active for today. Connect with the receptionist to change the slot timing. Thank you.`,
      url: passUrl,
      tag: `bhh-delayed-${id}-patient`,
      actions: [
        { action: 'arriving', title: 'On My Way' },
        { action: 'call', title: 'Call Reception' }
      ]
    },
    next_patient: {
      title: `You Are Next (#${id})`,
      body: 'You are next to see Dr. Deep Jyoti Barman. Please proceed to the consultation room.',
      url: passUrl,
      tag: `bhh-next-${id}-patient`
    },
    on_hold: {
      title: `Visit Paused (#${id})`,
      body: 'Your visit is marked as Stepped Out. Please let reception know when you return so we can add you back to the line.',
      url: passUrl,
      tag: `bhh-onhold-${id}-patient`
    },
    resumed: {
      title: `Welcome Back (#${id})`,
      body: 'You are back in the waiting line for Dr. Deep Jyoti Barman. We will notify you when your turn is next.',
      url: passUrl,
      tag: `bhh-resumed-${id}-patient`
    },
    completed: {
      title: `Consultation Completed (#${id})`,
      body: 'Your consultation is complete. Your prescription slip will be shared by the doctor. Thanks for visiting.',
      url: '/portal',
      tag: `bhh-completed-${id}-patient`
    },
    reminder_2h: {
      title: '2 Hours Until Your Appointment',
      body: `Reminder: You have a consultation with Dr. Deep Jyoti Barman scheduled at ${timeSlot} today (#${id}).`,
      url: passUrl,
      tag: `bhh-remind-2h-${id}`,
      actions: [
        { action: 'open', title: 'View Pass' },
        { action: 'call', title: 'Call Clinic' }
      ]
    },
    reminder_1h: {
      title: '1 Hour Remaining: Time to Head to Clinic',
      body: `Your slot is at ${timeSlot} (#${id}). Please arrive 10 mins early to check in at reception.`,
      url: passUrl,
      tag: `bhh-remind-1h-${id}`,
      actions: [
        { action: 'open', title: 'View Pass' },
        { action: 'call', title: 'Call Clinic' }
      ]
    }
  };

  return templates[eventType] || null;
}

/**
 * Build staff (doctor or attendance) push notification copy matching notificationTemplates.js.
 */
export function buildRolePushPayload(role, eventType, apt = {}) {
  const id = String(apt.id || '').trim();
  if (!id) return null;

  const patientName = String(apt.patientName || 'Patient').trim();
  const date = String(apt.date || '').trim();
  const timeSlot = String(apt.timeSlot || '').trim();
  const visitType = String(apt.type || '').trim();
  const rawIssue = String(apt.chiefComplaint || apt.consultation?.chiefComplaint || apt.symptoms || apt.reason || '').trim();
  const healthIssue = rawIssue && rawIssue.toUpperCase() !== 'N/A' && rawIssue !== '-' ? rawIssue : '';
  const headerLine = `${date}${date && timeSlot ? ' at ' : ''}${timeSlot}${visitType ? ` • ${visitType}` : ''}`.trim();
  const doctorUrl = `/doctor/patients/${apt.patientPhone || id}/c/${id}`;

  if (role === 'doctor') {
    const doctorTemplates = {
      booking_created: {
        title: `Appointment #${id} — ${patientName}`,
        body: healthIssue ? `${headerLine}\nHealth Issue: ${healthIssue}` : headerLine,
        url: doctorUrl,
        tag: `bhh-booking-${id}-doctor`,
        actions: [
          { action: 'open', title: 'Open Case' },
          { action: 'call_patient', title: 'Call Patient' }
        ]
      },
      next_patient: {
        title: `Next Patient #1: ${patientName} (#${id})`,
        body: `${visitType ? `${visitType} • ` : ''}Waiting at #1 in queue.`,
        url: doctorUrl,
        tag: `bhh-next-${id}-doctor`,
        actions: [
          { action: 'open', title: 'Start Consult' }
        ]
      }
    };
    return doctorTemplates[eventType] || null;
  }

  if (role === 'attendance') {
    const attendanceQueueActions = [
      { action: 'open', title: 'Open Queue' },
      { action: 'call_patient', title: 'Call Patient' }
    ];
    const attendanceTemplates = {
      booking_created: {
        title: `New Booking #${id} — ${patientName}`,
        body: `${headerLine}. Ready for reception check-in on arrival.`,
        url: '/attendance',
        tag: `bhh-booking-${id}-attendance`,
        actions: attendanceQueueActions
      },
      slot_released: {
        title: `Slot Released: #${id} (${patientName})`,
        body: `The ${timeSlot || 'scheduled'} slot is now open for other patients. Consultation remains active for today.`,
        url: '/attendance',
        tag: `bhh-slot-released-${id}-attendance`,
        actions: attendanceQueueActions
      },
      ask_to_ready: {
        title: `Ask to Be Ready: ${patientName} (#${id})`,
        body: `${patientName} is #2 in the waiting line. Please ask them to get ready.`,
        url: '/attendance',
        tag: `bhh-ready-${id}-attendance`,
        actions: attendanceQueueActions
      },
      delayed_walkin: {
        title: `Priority Walk-in: ${patientName} (#${id})`,
        body: `The ${timeSlot || 'scheduled'} slot was opened for other patients. Patient remains active today as Priority Walk-in.`,
        url: '/attendance',
        tag: `bhh-delayed-${id}-attendance`,
        actions: attendanceQueueActions
      },
      next_patient: {
        title: `Next Patient #1: ${patientName} (#${id})`,
        body: `Please guide ${patientName} to Dr. Deep Jyoti Barman's consultation room.`,
        url: '/attendance',
        tag: `bhh-next-${id}-attendance`,
        actions: attendanceQueueActions
      },
      completed: {
        title: `Consultation Completed: ${patientName} (#${id})`,
        body: `Visit #${id} is complete. Ready for medicine dispatch or follow-up scheduling.`,
        url: '/attendance',
        tag: `bhh-completed-${id}-attendance`,
        actions: [
          { action: 'open', title: 'Open Attendance' }
        ]
      }
    };
    return attendanceTemplates[eventType] || null;
  }

  return null;
}

/**
 * Send a data+webpush FCM message compatible with public/sw.js.
 */
export async function sendFcmPatientPush({ messaging, fcmToken, payload, apt = {} }) {
  if (!fcmToken || typeof fcmToken !== 'string') {
    return { ok: false, skipped: true, reason: 'missing_fcm_token' };
  }
  if (!payload || !payload.title) {
    return { ok: false, skipped: true, reason: 'invalid_payload' };
  }

  const actions = Array.isArray(payload.actions) ? payload.actions : [
    { action: 'open', title: 'View Booking' },
    { action: 'call', title: 'Call Clinic' }
  ];

  const message = {
    token: fcmToken,
    data: {
      title: String(payload.title),
      body: String(payload.body || ''),
      tag: String(payload.tag || `bhh-notif-${Date.now()}`),
      url: String(payload.url || '/portal'),
      appointmentId: String(apt.id || ''),
      patientName: String(apt.patientName || ''),
      patientPhone: String(apt.patientPhone || ''),
      helplinePhone: DEFAULT_HELPLINE_PHONE,
      whatsappPhone: DEFAULT_HELPLINE_PHONE,
      actions: JSON.stringify(actions)
    },
    webpush: {
      headers: { Urgency: 'high' },
      notification: {
        title: String(payload.title),
        body: String(payload.body || ''),
        icon: '/favicon.svg',
        badge: '/favicon.svg',
        tag: String(payload.tag || `bhh-notif-${Date.now()}`),
        requireInteraction: true,
        actions,
        data: {
          url: String(payload.url || '/portal'),
          appointmentId: String(apt.id || ''),
          patientName: String(apt.patientName || ''),
          patientPhone: String(apt.patientPhone || ''),
          helplinePhone: DEFAULT_HELPLINE_PHONE,
          whatsappPhone: DEFAULT_HELPLINE_PHONE
        }
      },
      fcmOptions: {
        link: `${CLINIC_ORIGIN}${payload.url || '/portal'}`
      }
    }
  };

  try {
    const messageId = await messaging.send(message);
    return { ok: true, messageId };
  } catch (err) {
    const code = err?.code || '';
    const isUnregistered =
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token';
    return {
      ok: false,
      invalidToken: isUnregistered,
      error: err?.message || 'Failed to send FCM push notification.'
    };
  }
}

/**
 * Parse "YYYY-MM-DD" and "hh:mm AM/PM" (IST, UTC+05:30) into epoch milliseconds.
 */
export function parseSlotIstMs(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const dateMatch = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const timeMatch = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!dateMatch || !timeMatch) return null;

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const meridian = (timeMatch[3] || '').toUpperCase();

  if (meridian === 'PM' && hour < 12) hour += 12;
  if (meridian === 'AM' && hour === 12) hour = 0;

  // Convert IST wall-clock time to UTC epoch ms by subtracting 5h30m.
  return Date.UTC(year, month - 1, day, hour, minute, 0) - (5.5 * 60 * 60 * 1000);
}

/**
 * Return current date string in IST (YYYY-MM-DD).
 */
export function getTodayIstDate(nowMs = Date.now()) {
  const istDate = new Date(nowMs + (5.5 * 60 * 60 * 1000));
  return istDate.toISOString().slice(0, 10);
}
