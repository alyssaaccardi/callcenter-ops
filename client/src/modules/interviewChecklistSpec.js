// Static spec for the Interview Checklist. The server stores answers as an
// opaque JSON blob keyed by these ids, so adding/reordering items here is a
// client-only change (old answers stay readable, just invisible).

export const CHECKLIST_ITEMS = [
  { id: 'called_to_setup',          label: 'Called candidate to set up an interview?' },
  { id: 'told_to_fill_app',         label: 'Told candidate to fill out application prior to interview?' },
  { id: 'confirmed_webcam',         label: 'Confirmed candidate has a webcam?' },
  { id: 'confirmed_email',          label: "Confirmed candidate's email address?" },
  { id: 'scheduled_and_sent',       label: 'Added date and time of interview and sent the invite email?' },
  { id: 'email_delivered',          label: 'Confirmed email sent (check activity feed)?' },
  { id: 'added_to_calendar',        label: 'Added interview to Training/Interview Calendar?' },
  { id: 'no_show_handled',          label: 'If candidate did not show, updated notes and moved to No-Show?' },
  { id: 'interview_and_typing',     label: 'Candidate showed and interview and typing test were conducted?' },
  { id: 'notes_added_to_record',    label: 'Application and notes added to candidate record?' },
  { id: 'not_moving_rejected',      label: 'If not moving forward, moved stage to Rejected so the email goes out?' },
  { id: 'references_called',        label: 'If moving forward, obtained and called 2 professional references?' },
  { id: 'background_check_ny',      label: 'Background checked for NY State residents?' },
  { id: 'red_flags_rejected',       label: 'If red flags, moved stage to Rejected so the email goes out?' },
];

export const QUESTIONS = [
  { id: 'how_heard',          label: 'How did the candidate hear about our job posting?' },
  { id: 'why_appeal',         label: 'Why did the position appeal to the candidate?' },
  { id: 'dressed_appropriately', label: 'Was the candidate dressed appropriately?' },
  { id: 'overall_demeanor',   label: 'How was the candidate’s overall demeanour?' },
  { id: 'tech_savvy',         label: 'Was the candidate tech savvy?' },
  { id: 'oral_communication', label: 'Did the candidate have good oral communication / phone voice?' },
  { id: 'written_communication', label: 'How was the candidate’s written communication?' },
  { id: 'customer_service',   label: 'Did the candidate exhibit customer service skills?' },
  { id: 'typing_wpm',         label: 'How fast did the candidate type? (WPM)', type: 'number' },
  { id: 'education_level',    label: 'What is the candidate’s current education level?' },
  { id: 'can_handle_pace',    label: 'Do you feel this candidate can handle this fast paced work environment?' },
  { id: 'red_flags',          label: 'List any possible conflicts / red flags:', type: 'textarea' },
];

// Compute completeness — what we count as "done enough" to clear the soft gate.
// Rule: completed_at set OR every checklist item has an explicit yes/no answer
// AND every question except red_flags is filled in. Kept simple for now.
export function isChecklistSubstantive(answers) {
  if (!answers) return false;
  const c = answers.checklist || {};
  const q = answers.questions || {};
  const everyChecklistAnswered = CHECKLIST_ITEMS.every(it => {
    const v = c[it.id];
    return v && (v.answer === 'yes' || v.answer === 'no' || v.answer === 'na');
  });
  const everyQuestionAnswered = QUESTIONS.every(qd => {
    if (qd.id === 'red_flags') return true;
    const v = q[qd.id];
    return v != null && String(v).trim() !== '';
  });
  return everyChecklistAnswered && everyQuestionAnswered;
}
