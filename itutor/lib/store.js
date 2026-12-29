import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { token, transaction } from './security.js';

export function openStore(path = ':memory:', demo = false) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('student','tutor','admin')),
      verified INTEGER NOT NULL DEFAULT 0, suspended INTEGER NOT NULL DEFAULT 0,
      demo INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest',
      mfa_secret TEXT, consent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reminders_email INTEGER NOT NULL DEFAULT 1, messages_email INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_tokens (
      hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL, expires INTEGER NOT NULL, destination TEXT
    );
    CREATE TABLE IF NOT EXISTS profiles (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      headline TEXT NOT NULL, bio TEXT NOT NULL, city TEXT NOT NULL, credentials TEXT NOT NULL,
      experience INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','approved','changes_requested','rejected')),
      credentials_verified INTEGER NOT NULL DEFAULT 0, review_note TEXT NOT NULL DEFAULT '',
      paused INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL DEFAULT 'Europe/Bucharest',
      availability TEXT NOT NULL DEFAULT '[]', exceptions TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS offers (
      id INTEGER PRIMARY KEY, tutor_id INTEGER NOT NULL REFERENCES profiles(user_id) ON DELETE CASCADE,
      subject TEXT NOT NULL, specialty TEXT NOT NULL, exam TEXT NOT NULL, curriculum TEXT NOT NULL,
      class_name TEXT NOT NULL, level TEXT NOT NULL, mode TEXT NOT NULL,
      price_cents INTEGER NOT NULL, duration INTEGER NOT NULL DEFAULT 60,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES users(id),
      tutor_id INTEGER NOT NULL REFERENCES users(id), offer_id INTEGER NOT NULL REFERENCES offers(id),
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, message TEXT NOT NULL,
      subject TEXT NOT NULL, price_cents INTEGER NOT NULL, duration INTEGER NOT NULL,
      mode TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'RON',
      offer_snapshot TEXT NOT NULL DEFAULT '{}',
      request_key TEXT NOT NULL, response_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','withdrawn','expired','cancelled','completed','disputed','non_delivery')),
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(student_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY, actor_id INTEGER REFERENCES users(id), action TEXT NOT NULL,
      target_id INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS credentials (
      tutor_id INTEGER PRIMARY KEY REFERENCES profiles(user_id), claim TEXT NOT NULL,
      evidence BLOB, state TEXT NOT NULL DEFAULT 'self_reported',
      note TEXT NOT NULL DEFAULT '', reviewed_by INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS favorites (
      student_id INTEGER NOT NULL REFERENCES users(id), tutor_id INTEGER NOT NULL REFERENCES users(id),
      PRIMARY KEY(student_id,tutor_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id),
      sender_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
      body TEXT NOT NULL, reference TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS mail_queue (
      id INTEGER PRIMARY KEY, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS classrooms (
      booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, provider TEXT NOT NULL,
      room TEXT NOT NULL UNIQUE, PRIMARY KEY(booking_id,starts_at,ends_at,provider)
    );
    CREATE TABLE IF NOT EXISTS booking_events (
      id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id), actor_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS reschedules (
      id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id), proposer_id INTEGER NOT NULL REFERENCES users(id),
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed', expires TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_proposal ON reschedules(booking_id) WHERE status = 'proposed';
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
      student_id INTEGER NOT NULL REFERENCES users(id), tutor_id INTEGER NOT NULL REFERENCES users(id),
      rating INTEGER NOT NULL, body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS review_revisions (
      id INTEGER PRIMARY KEY, review_id INTEGER NOT NULL REFERENCES reviews(id),
      rating INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY, reporter_id INTEGER NOT NULL REFERENCES users(id), target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',
      resolution TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS offers_tutor ON offers(tutor_id, active);
    CREATE INDEX IF NOT EXISTS bookings_tutor ON bookings(tutor_id, status, starts_at);
    CREATE INDEX IF NOT EXISTS bookings_student ON bookings(student_id, status, starts_at);
  `);
  const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  for (const column of ['reminders_email', 'messages_email']) {
    if (!userColumns.has(column)) db.exec(`ALTER TABLE users ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 1`);
  }
  if (!db.prepare('PRAGMA table_info(bookings)').all().some(c => c.name === 'offer_snapshot')) {
    db.exec("ALTER TABLE bookings ADD COLUMN offer_snapshot TEXT NOT NULL DEFAULT '{}'");
  }
  for (const name of ['Mathematics', 'Romanian', 'English', 'Chemistry', 'Physics', 'Computer science', 'Biology', 'History', 'French', 'German']) {
    db.prepare('INSERT OR IGNORE INTO categories VALUES(?)').run(name);
  }
  if (demo) transaction(db, () => seedDemo(db));
  return db;
}

function seedDemo(db) {
  const tutors = [
    ['Ana Popescu', 'Making complex maths click.', 'Bucharest', 'MSc Mathematics; qualified teacher', 8, 'Mathematics', 'Algebra & calculus', 'Bacalaureat', 'Romanian national curriculum', 'Grade 9-12', 'High school', 'Both', 10000, 'I turn tricky concepts into small, achievable wins. Expect a patient approach, practical examples, and a plan built around how you learn.'],
    ['Andrei Ionescu', 'Your next chapter starts here.', 'Cluj-Napoca', 'BA English Literature; CELTA', 6, 'English', 'Writing & conversation', 'IELTS', 'Cambridge', 'B1-C2', 'Adult', 'Online', 8500, 'Build confidence in your voice, sharpen your writing, and feel ready for your next exam. Every session combines clear feedback with space to explore.'],
    ['Ioana Marinescu', 'Science, without the overwhelm.', 'Timisoara', 'PhD Chemistry; university lecturer', 10, 'Chemistry', 'Organic chemistry', 'Medical admission', 'Romanian national curriculum', 'Grade 11-12', 'High school', 'Both', 14000, 'From your first reaction equation to advanced organic chemistry, I help you connect the dots and understand the why behind the science.'],
    ['Vlad Dumitrescu', 'Build skills. Then build something.', 'Iasi', 'BSc Computer Science; software engineer', 5, 'Computer science', 'Python & programming', '', 'University', 'Introduction to programming', 'University', 'Online', 12000, 'Learn by doing with hands-on projects, thoughtful code reviews, and approachable explanations. Beginners and university students are welcome.'],
    ['Elena Radu', 'A little curiosity goes a long way.', 'Brasov', 'MEd Primary Education', 12, 'Romanian', 'Reading & foundations', 'Evaluare Nationala', 'Romanian national curriculum', 'Grade 5-8', 'Middle school', 'In person', 7000, 'A warm, encouraging space to grow. I use visual tools and everyday examples to make learning feel less like work and more like discovery.'],
    ['Mihai Stan', 'Ready for your breakthrough?', 'Bucharest', 'MSc Physics; qualified teacher', 9, 'Physics', 'Mechanics & electricity', 'Bacalaureat', 'Romanian national curriculum', 'Grade 9-12', 'High school', 'Online', 11000, 'Develop real understanding and a clear strategy for exam day. We work through challenging problems together, at your pace.'],
    ['Daria Enache', 'Fractions you can see and touch.', 'Sibiu', 'BA Primary Education; Montessori training', 4, 'Mathematics', 'Arithmetic & fractions', '', 'Romanian national curriculum', 'Grade 1-4', 'Primary', 'In person', 4500, 'We fold paper, measure ingredients and play number games before moving from pictures to written calculations.'],
    ['Radu Pavel', 'Find the shortcut in a geometry problem.', 'Craiova', 'BSc Mathematics; teaching certificate', 7, 'Mathematics', 'Geometry & word problems', 'Evaluare Nationala', 'Romanian national curriculum', 'Grade 8', 'Middle school', 'Both', 7500, 'Bring a problem you got stuck on. We draw it together, compare two solutions and practise a similar exam question against the clock.'],
    ['Simona Matei', 'Read your first books in English.', 'Oradea', 'BA Applied Languages; Cambridge TKT Young Learners', 3, 'English', 'Phonics & storytelling', 'Cambridge Starters', 'Cambridge English', 'Pre-A1', 'Primary', 'Online', 5000, 'Picture books and short games help new readers recognise sounds, read aloud and retell a story in their own words.'],
    ['Paul Neagu', 'From a cell diagram to a working system.', 'Constanta', 'MSc Molecular Biology; laboratory instructor', 8, 'Biology', 'Cell biology & genetics', 'IB Biology HL', 'International Baccalaureate', 'Grade 11-12', 'High school', 'Online', 15500, 'Learn to read unfamiliar graphs, predict inheritance patterns and write precise answers to data-based questions.'],
    ['Irina Dobre', 'Make anatomy easier to remember.', 'Cluj-Napoca', 'MD; anatomy teaching assistant', 6, 'Biology', 'Human anatomy & physiology', 'Medical admission', 'UMF entrance syllabus', 'Grade 12', 'High school', 'Both', 18000, 'We map organs and their functions, then use timed multiple-choice sets to identify the topics worth revisiting.'],
    ['Victor Barbu', 'Make a case with historical sources.', 'Bucharest', 'PhD History; museum educator', 14, 'History', 'Modern Romanian history', 'Bacalaureat', 'Romanian national curriculum', 'Grade 12', 'High school', 'In person', 9500, 'Compare maps, letters and political speeches to build a timeline and turn evidence into a structured exam essay.'],
    ['Laura Petrescu', 'Speak French beyond the textbook.', 'Brasov', 'MA French Studies; DELF examiner training', 11, 'French', 'Conversation & listening', 'DELF B2', 'CEFR', 'B2', 'Adult', 'Both', 10500, 'Practise defending an opinion in French. I use radio clips, short debates and feedback on pronunciation to prepare you for the oral exam.'],
    ['Stefan Muresan', 'German for your first week at work.', 'Timisoara', 'Goethe-Zertifikat C2; business translator', 9, 'German', 'Business German', 'Goethe-Zertifikat B1', 'CEFR', 'B1', 'Adult', 'Online', 13000, 'Rehearse job interviews, team meetings and phone calls. We rewrite a short work email together at the end of each lesson.'],
    ['Oana Tudor', 'A first look at coding through games.', 'Galati', 'BSc Informatics; coding club mentor', 2, 'Computer science', 'Scratch & computational thinking', '', 'Creative computing', 'Grade 5-6', 'Middle school', 'Online', 5500, 'Make a sprite move, add a scoring system and debug a game while learning how loops, conditions and variables work.'],
    ['Dan Voicu', 'Explain why your algorithm works.', 'Iasi', 'MSc Computer Science; senior software engineer', 12, 'Computer science', 'Algorithms & data structures', 'Technical interviews', 'University', 'Year 2', 'University', 'Online', 20000, 'Trace graph algorithms by hand, implement them in C++ and compare the time and memory costs of alternative solutions.'],
    ['Bianca Ilie', 'Write a literary essay with a clear argument.', 'Pitesti', 'MA Romanian Literature; qualified teacher', 16, 'Romanian', 'Literary analysis & essay writing', 'Bacalaureat', 'Romanian national curriculum', 'Grade 11-12', 'High school', 'Both', 9000, 'Start with a passage, choose a thesis and build an outline. I mark one practice paragraph each session against the exam rubric.'],
    ['Adrian Luca', 'Understand uncertainty in real data.', 'Cluj-Napoca', 'PhD Statistics; university lecturer', 13, 'Mathematics', 'Probability & regression', '', 'University', 'Year 1-3', 'University', 'Both', 16500, 'Use real datasets in R to choose a model, interpret confidence intervals and explain what your results do and do not show.']
  ];
  const existing = new Set(db.prepare("SELECT name FROM users WHERE demo=1 AND role='tutor'").all().map(row => row.name));
  for (const [name, headline, city, credentials, experience, subject, specialty, exam, curriculum, className, level, mode, price, bio] of tutors) {
    if (existing.has(name)) continue;
    const { lastInsertRowid: id } = db.prepare('INSERT INTO users(name,email,password_hash,role,verified,demo) VALUES(?,?,?,?,1,1)')
      .run(name, `sample-${token()}@example.invalid`, 'disabled', 'tutor');
    db.prepare("INSERT INTO profiles(user_id,headline,bio,city,credentials,experience,status,availability) VALUES(?,?,?,?,?,?,'approved',?)")
      .run(id, headline, bio, city, credentials, experience, JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, start: '09:00', end: '20:00' }))));
    db.prepare('INSERT INTO offers(tutor_id,subject,specialty,exam,curriculum,class_name,level,mode,price_cents) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, subject, specialty, exam, curriculum, className, level, mode, price);
  }
}
