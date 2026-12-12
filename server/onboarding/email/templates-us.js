// US transactional email composers. Each function takes a merge context +
// optional calendar/ics links and returns { subject, html, text } ready to
// send. Keys match pipeline_stages.entry_template_key values.

const L = require('./layout');

function nz(v) { return v == null || v === '' ? null : String(v); }

// Fail-fast if any required merge field is missing. Caller decides what to do.
function assertMerge(ctx, required) {
  const missing = required.filter(k => !nz(ctx[k]));
  if (missing.length) {
    const err = new Error(`Missing merge fields: ${missing.join(', ')}`);
    err.code = 'missing_merge_fields';
    err.missing = missing;
    throw err;
  }
}

function joinTimeLabel(time) {
  const t = String(time || '').trim();
  if (!t) return '';
  if (/ET\b|Eastern\b/i.test(t)) return t;
  return `${t} Eastern (ET)`;
}

// ───────────────────────────────────────────────────────────────────────────
// 1) interview_invite
// ───────────────────────────────────────────────────────────────────────────
async function interviewInvite(ctx, { calendarGoogle, calendarIcs } = {}) {
  assertMerge(ctx, [
    'first_name', 'position', 'interview_date', 'interview_time', 'duration',
    'interviewer_name', 'meet_link', 'application_link',
    'sender_name',
  ]);

  const subject = `Your interview with Ring Savvy Inc. | Answering Legal`;
  const sections = [
    L.hero(`${ctx.position} · Interview`, 'Your interview is scheduled'),
    L.greeting(ctx.first_name,
      `Thanks for applying to Answering Legal. We'd love to get to know you. Here are the details for your virtual interview.`),
    L.detailsCard('Interview details', [
      { icon: '📅', label: 'Date',        value: ctx.interview_date },
      { icon: '⏰', label: 'Time',        value: joinTimeLabel(ctx.interview_time) },
      { icon: '⏳', label: 'Length',      value: `${ctx.duration} minutes` },
      { icon: '💼', label: 'Position',    value: ctx.position },
      { icon: '🧑‍💼', label: 'Interviewer', value: ctx.interviewer_name },
    ]),
    L.primaryButton({
      text: 'Join Google Meet',
      href: ctx.meet_link,
      calendarGoogle, calendarIcs,
    }),
    L.goldCallout('Required before your interview',
      `Please complete your application. It takes about 10 minutes and you can save and come back.`),
    L.outlineButton({ text: 'Complete your application', href: ctx.application_link }),
    L.checklist('Before you join', [
      'Find a quiet space with a stable internet connection',
      'Use a computer with Chrome, plus a headset if you have one',
      'Join 5 minutes early so we can start on time',
      'Have your application completed beforehand',
    ]),
    L.paragraph(`Need a different time? Just reply to this email and we'll find one that works.`),
    L.signature(ctx.sender_name, ctx.sender_title),
  ];

  const { html, errors } = await L.renderEmail(sections);
  const text = L.renderPlainText({
    eyebrow: `${ctx.position} · Interview`,
    headline: 'Your interview is scheduled',
    greetingTo: ctx.first_name,
    intro: `Thanks for applying to Answering Legal. Here are the details for your virtual interview.`,
    details: [
      { label: 'Date', value: ctx.interview_date },
      { label: 'Time', value: joinTimeLabel(ctx.interview_time) },
      { label: 'Length', value: `${ctx.duration} minutes` },
      { label: 'Position', value: ctx.position },
      { label: 'Interviewer', value: ctx.interviewer_name },
    ],
    buttons: [
      { text: 'Join Google Meet', href: ctx.meet_link },
      { text: 'Complete your application', href: ctx.application_link },
    ],
    lists: [
      {
        heading: 'Before you join',
        items: [
          'Find a quiet space with a stable internet connection',
          'Use a computer with Chrome, plus a headset if you have one',
          'Join 5 minutes early so we can start on time',
          'Have your application completed beforehand',
        ],
      },
    ],
    closing: `Need a different time? Just reply to this email and we'll find one that works.`,
    signatureName: ctx.sender_name,
  });

  return { subject, html, text, errors };
}

// ───────────────────────────────────────────────────────────────────────────
// 2) training_day1
// ───────────────────────────────────────────────────────────────────────────
async function trainingDay1(ctx, { calendarGoogle, calendarIcs } = {}) {
  assertMerge(ctx, [
    'first_name', 'training_day1_date', 'training_day1_time',
    'training_day1_meet_link', 'onboarding_phone', 'sender_name',
  ]);

  const subject = `Day 1 Training Link and Requirements with Ring Savvy Inc.`;
  const sections = [
    L.hero('Training Day 1', 'Welcome to Ring Savvy Inc.!'),
    L.greeting(ctx.first_name,
      `Your first day of training is scheduled. Here is everything you need before you join your virtual session.`),
    L.detailsCard('Day 1 details', [
      { icon: '📅', label: 'Date',    value: ctx.training_day1_date },
      { icon: '⏰', label: 'Time',    value: joinTimeLabel(ctx.training_day1_time) },
      { icon: '💻', label: 'Format',  value: 'Virtual · business casual dress' },
    ]),
    L.goldCallout('Before training: new hire paperwork',
      `During the week before training you'll receive two emails from Ring Savvy Inc. through PandaDoc with your onboarding documents. Please complete them before you join.<br/><br/>Use a laptop or desktop computer, and double-check everything you enter for accuracy.`),
    L.cards('Have these ready on Day 1', [
      {
        title: 'E-Verify',
        body: 'Two valid, physical forms of ID to show your Training Specialist. Pictures or copies are not accepted.',
      },
      {
        title: 'Payroll / direct deposit',
        body: 'A voided check or a direct deposit form from your bank.',
      },
    ]),
    L.primaryButton({
      text: 'Join Day 1 on Google Meet',
      href: ctx.training_day1_meet_link,
      calendarGoogle, calendarIcs,
    }),
    L.checklist('Important reminders', [
      'Employment is contingent on passing training. If you do not pass, you will not be offered the position.',
      'You will be paid for all time spent in training, whether or not you pass.',
      'Training is virtual, but our dress code is business casual.',
    ]),
    L.paragraph(`Questions or trouble with your paperwork? Call us at <strong>${ctx.onboarding_phone}</strong>. We're excited to have you on the team!`),
    L.signature(ctx.sender_name, ctx.sender_title),
  ];

  const { html, errors } = await L.renderEmail(sections);
  const text = L.renderPlainText({
    eyebrow: 'Training Day 1',
    headline: 'Welcome to Ring Savvy Inc.!',
    greetingTo: ctx.first_name,
    intro: `Your first day of training is scheduled. Here's everything you need before you join your virtual session.`,
    details: [
      { label: 'Date',   value: ctx.training_day1_date },
      { label: 'Time',   value: joinTimeLabel(ctx.training_day1_time) },
      { label: 'Format', value: 'Virtual · business casual dress' },
    ],
    buttons: [{ text: 'Join Day 1 on Google Meet', href: ctx.training_day1_meet_link }],
    lists: [
      {
        heading: 'Before training: new hire paperwork',
        items: [
          'Expect two PandaDoc emails with your onboarding documents; complete them before you join',
          'Use a laptop or desktop; double-check everything for accuracy',
        ],
      },
      {
        heading: 'Have these ready on Day 1',
        items: [
          'E-Verify: two valid physical forms of ID (no pictures or copies)',
          'Payroll: voided check or direct deposit form',
        ],
      },
      {
        heading: 'Important reminders',
        items: [
          'Employment is contingent on passing training',
          'You will be paid for all time spent in training, whether or not you pass',
          'Training is virtual, dress code is business casual',
        ],
      },
    ],
    closing: `Questions or trouble with your paperwork? Call us at ${ctx.onboarding_phone}. We're excited to have you on the team!`,
    signatureName: ctx.sender_name,
  });

  return { subject, html, text, errors };
}

// ───────────────────────────────────────────────────────────────────────────
// 3) training_day2
// ───────────────────────────────────────────────────────────────────────────
async function trainingDay2(ctx, { calendarGoogle, calendarIcs } = {}) {
  assertMerge(ctx, [
    'first_name', 'training_day2_date', 'training_day2_time',
    'training_day2_meet_link', 'trainer_name', 'staff_site_url',
    'onboarding_phone', 'sender_name',
  ]);

  const subject = `Day 2 Training Link with Ring Savvy Inc.`;
  const sections = [
    L.hero('Training Day 2', 'See you for Day 2'),
    L.greeting(ctx.first_name,
      `Great work today! Here are the details and your link for your second day of training.`),
    L.detailsCard('Day 2 details', [
      { icon: '📅', label: 'Date',    value: ctx.training_day2_date },
      { icon: '⏰', label: 'Time',    value: joinTimeLabel(ctx.training_day2_time) },
      { icon: '🧑‍🏫', label: 'Trainer', value: ctx.trainer_name },
    ]),
    L.primaryButton({
      text: 'Join Day 2 on Google Meet',
      href: ctx.training_day2_meet_link,
      calendarGoogle, calendarIcs,
    }),
    L.cards(`Today's recap: the Ring Savvy Staff Website`, [
      {
        title: 'Your central resource',
        body: 'Everything you need to stay informed, report absences, and get live support on shift through Clask.',
      },
    ]),
    L.outlineButton({ text: `Open ${ctx.staff_site_url}`, href: ctx.staff_site_url }),
    L.paragraph(`Bookmark it and check it regularly for important updates and resources.`),
    L.paragraph(`Questions before Day 2? Call us at <strong>${ctx.onboarding_phone}</strong>.`),
    L.signature(ctx.sender_name, ctx.sender_title),
  ];

  const { html, errors } = await L.renderEmail(sections);
  const text = L.renderPlainText({
    eyebrow: 'Training Day 2',
    headline: 'See you for Day 2',
    greetingTo: ctx.first_name,
    intro: `Great work today! Here are the details and your link for your second day of training.`,
    details: [
      { label: 'Date',    value: ctx.training_day2_date },
      { label: 'Time',    value: joinTimeLabel(ctx.training_day2_time) },
      { label: 'Trainer', value: ctx.trainer_name },
    ],
    buttons: [
      { text: 'Join Day 2 on Google Meet', href: ctx.training_day2_meet_link },
      { text: 'Open the Ring Savvy Staff Website', href: ctx.staff_site_url },
    ],
    closing: `Bookmark the staff site and check it regularly for important updates. Questions before Day 2? Call us at ${ctx.onboarding_phone}.`,
    signatureName: ctx.sender_name,
  });

  return { subject, html, text, errors };
}

// ───────────────────────────────────────────────────────────────────────────
// 4) passed_training
// ───────────────────────────────────────────────────────────────────────────
async function passedTraining(ctx) {
  assertMerge(ctx, [
    'first_name', 'qc_shifts', 'helpline_phone', 'staff_site_url', 'sender_name',
  ]);

  const shiftRows = (ctx.qc_shifts || []).map((s, i) => ({
    num:  i + 1,
    date: s.date_label || s.date,
    time: s.time_label || `${s.start} – ${s.end}`,
  }));

  const subject = `Congratulations! Your QC shift schedule with Ring Savvy Inc.`;
  const sections = [
    L.hero('Passed Training', 'Congratulations, you passed training!'),
    L.greeting(ctx.first_name,
      `Welcome to the next phase as a Call Center Operator. Before you work on your own, you'll complete five shifts with a Quality Control (QC) buddy who will coach you on designated training accounts.`),
    L.qcShiftsTable('Your QC shifts', shiftRows),
    L.paragraph(`Please make sure you're available and prepared for each one.`),
    L.numberedSteps('At the start of every shift', [
      `Clock in through Workday at your scheduled start time.`,
      `Open your call-taking application and stay on the blue login screen.`,
      `Call the Employee Helpline at <strong>${L.esc(ctx.helpline_phone)}</strong> and select option 3 to reach QC.`,
      `Connect with your QC buddy, who will give you credentials and guide your shift.`,
    ]),
    L.goldCallout('Important',
      `Don't log in or take calls on your own. Wait for your QC buddy to give you credentials and instructions.`),
    L.cards('What to expect', [
      {
        title: 'Hands-on coaching',
        body: 'Your QC buddy guides you through live calls and reinforces what you learned in training.',
      },
      {
        title: 'Make the most of it',
        body: 'Ask questions, take notes, and use the tips your buddy shares. Arrive on time and ready for every shift.',
      },
    ]),
    L.paragraph(`<strong>Need help?</strong> Technical issues or can't connect? Call the Employee Helpline at <strong>${L.esc(ctx.helpline_phone)}</strong> and select option 3 for QC. The number is also at the top right of <a href="${L.esc(ctx.staff_site_url)}">${L.esc(ctx.staff_site_url)}</a>.`),
    L.paragraph(`We look forward to seeing you grow and succeed with us!`),
    L.signature(ctx.sender_name, ctx.sender_title),
  ];

  const { html, errors } = await L.renderEmail(sections);
  const textShiftLines = shiftRows.map(s => `  Shift ${s.num}: ${s.date} · ${s.time}`);
  const text = L.renderPlainText({
    eyebrow: 'Passed Training',
    headline: 'Congratulations, you passed training!',
    greetingTo: ctx.first_name,
    intro: `Welcome to the next phase as a Call Center Operator. Before you work on your own, you'll complete five shifts with a QC buddy who will coach you on designated training accounts.`,
    lists: [
      { heading: 'Your QC shifts', items: textShiftLines },
      {
        heading: 'At the start of every shift',
        items: [
          'Clock in through Workday at your scheduled start time',
          'Open your call-taking application and stay on the blue login screen',
          `Call the Employee Helpline at ${ctx.helpline_phone} and select option 3 to reach QC`,
          'Connect with your QC buddy, who will give you credentials and guide your shift',
        ],
      },
      {
        heading: 'What to expect',
        items: [
          'Hands-on coaching from your QC buddy',
          'Ask questions, take notes, arrive on time and ready',
        ],
      },
    ],
    closing: `Important: do not log in or take calls on your own; wait for your QC buddy. Need help? Call ${ctx.helpline_phone} option 3 for QC — the number is also at the top right of ${ctx.staff_site_url}. We look forward to seeing you grow and succeed with us!`,
    signatureName: ctx.sender_name,
  });

  return { subject, html, text, errors };
}

// ───────────────────────────────────────────────────────────────────────────
// 5) interview_reschedule
// ───────────────────────────────────────────────────────────────────────────
async function interviewReschedule(ctx, { calendarGoogle, calendarIcs } = {}) {
  assertMerge(ctx, [
    'first_name', 'position', 'interview_date', 'interview_time', 'duration',
    'interviewer_name', 'meet_link', 'sender_name',
  ]);

  const subject = `Your interview with Ring Savvy Inc. — rescheduled to ${ctx.interview_date}`;
  const sections = [
    L.hero(`${ctx.position} · Interview rescheduled`, 'New time for your interview'),
    L.greeting(ctx.first_name,
      `Your interview with Ring Savvy Inc. has been rescheduled. The new details are below — the Google Meet link is the same.`),
    L.detailsCard('New interview details', [
      { icon: '📅', label: 'Date',        value: ctx.interview_date },
      { icon: '⏰', label: 'Time',        value: joinTimeLabel(ctx.interview_time) },
      { icon: '⏳', label: 'Length',      value: `${ctx.duration} minutes` },
      { icon: '💼', label: 'Position',    value: ctx.position },
      { icon: '🧑‍💼', label: 'Interviewer', value: ctx.interviewer_name },
    ]),
    L.primaryButton({
      text: 'Join Google Meet',
      href: ctx.meet_link,
      calendarGoogle, calendarIcs,
    }),
    L.paragraph(`If this new time doesn't work, just reply and we'll find another one that fits your schedule.`),
    L.signature(ctx.sender_name, ctx.sender_title),
  ];

  const { html, errors } = await L.renderEmail(sections);
  const text = L.renderPlainText({
    eyebrow: `${ctx.position} · Interview rescheduled`,
    headline: 'New time for your interview',
    greetingTo: ctx.first_name,
    intro: `Your interview with Ring Savvy Inc. has been rescheduled. The new details are below — the Google Meet link is the same.`,
    details: [
      { label: 'Date', value: ctx.interview_date },
      { label: 'Time', value: joinTimeLabel(ctx.interview_time) },
      { label: 'Length', value: `${ctx.duration} minutes` },
      { label: 'Position', value: ctx.position },
      { label: 'Interviewer', value: ctx.interviewer_name },
    ],
    buttons: [{ text: 'Join Google Meet', href: ctx.meet_link }],
    closing: `If this new time doesn't work, just reply and we'll find another one.`,
    signatureName: ctx.sender_name,
  });

  return { subject, html, text, errors };
}

module.exports = {
  interview_invite:      interviewInvite,
  interview_reschedule:  interviewReschedule,
  training_day1:         trainingDay1,
  training_day2:         trainingDay2,
  passed_training:       passedTraining,
};
