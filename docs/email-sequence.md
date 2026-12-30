# BetterChoice Email Autoresponder Sequence (EN & HE)

4-email onboarding and retention sequence for users who opt in to BetterChoice email updates.
- **English group:** `MAILERLITE_GROUP_EN` (links use `lang=en`)
- **Hebrew group:** `MAILERLITE_GROUP_HE` (links use `lang=he`)
- **Day 2 condition:** Send only if the subscriber's `has_logged_meal` field is not `true` (or they have not logged a meal yet).
- **Unsubscribe:** Include MailerLite's unsubscribe link (`{$unsubscribe}`) in the footer of every email.

---

## English Sequence

### Email 1 (Day 0): Welcome
**Subject:** Welcome to BetterChoice 👋

Hi {$name|there},

Thanks for joining BetterChoice. You now have a simple way to keep track of your meals and see what is actually on your plate each day.

A good way to start is to log your very next meal. Take a quick photo or type it in, and the app handles the rest. No need to be perfect from day one.

If anything feels confusing or you have a question, just hit reply. We read every message.

The BetterChoice team

---

### Email 2 (Day 2, if no meal logged): Gentle Nudge
**Subject:** Ready to log your first meal?

Hi {$name|there},

We noticed you have not logged a meal yet, and that is totally fine. Getting started is usually the hardest part.

Next time you eat, try logging just that one meal. It takes about 10 seconds with a photo, and it gives you a quick look at your calories and macros without any manual searching.

Open BetterChoice whenever you are ready and give it a quick try.

The BetterChoice team

---

### Email 3 (Day 6 or 7): Short Feedback Ask
**Subject:** Quick question about BetterChoice

Hi {$name|there},

You have been with BetterChoice for about a week now. How has it been so far?

If something is working well for you, or if something feels annoying or missing, we would genuinely love to hear it. Just reply to this email with a line or two. Your feedback goes straight to the team building the app.

Thanks for trying BetterChoice with us 🙂

The BetterChoice team

---

### Email 4 (Day 14): Win-Back
**Subject:** Still thinking about tracking your meals?

Hi {$name|there},

It has been two weeks since you signed up for BetterChoice. Life gets busy, and it is easy for a new habit to slip.

If you want to pick it back up, you do not need to log every single bite. Even logging one meal a day helps build a clearer picture of your routine over time.

Whenever you want to jump back in, your account is right there waiting.

The BetterChoice team

---

## Hebrew Sequence (עברית)

### מייל 1 (יום 0): ברוכים הבאים
**נושא:** ברוכים הבאים ל-BetterChoice 👋

היי {$name|},

כיף שהצטרפת ל-BetterChoice. מעכשיו יש דרך פשוטה לעקוב אחרי הארוחות ולראות בצורה ברורה מה נכנס לצלחת במהלך היום.

הדרך הכי קלה להתחיל היא פשוט לתעד את הארוחה הבאה. צילום מהיר או הקלדה קצרה, והאפליקציה עושה את השאר. אין צורך לשאוף לשלמות מהיום הראשון.

אם משהו לא ברור או שיש שאלה, אפשר פשוט להשיב למייל הזה. אנחנו קוראים כל הודעה.

צוות BetterChoice

---

### מייל 2 (יום 2, אם עדיין לא תועדה ארוחה): תזכורת עדינה
**נושא:** זמן טוב לתעד את הארוחה הראשונה?

היי {$name|},

שמנו לב שעדיין לא תועדה אצלך ארוחה, וזה לגמרי בסדר. הצעד הראשון הוא בדרך כלל החלק הכי מאתגר.

בארוחה הבאה, כדאי לנסות לתעד רק אותה. צילום קצר לוקח בערך 10 שניות ונותן מבט מהיר על הקלוריות והערכים התזונתיים בלי לחפש ידנית.

אפשר לפתוח את BetterChoice בזמן שנוח לך ולנסות פעם אחת.

צוות BetterChoice

---

### מייל 3 (יום 6 או 7): שאלת פידבק קצרה
**נושא:** שאלה קצרה על BetterChoice

היי {$name|},

עבר בערך שבוע מאז ההצטרפות ל-BetterChoice. איך הולך בינתיים?

אם יש משהו שעובד לך טוב, או משהו שמרגיש מציק או חסר, ממש נשמח לשמוע. אפשר פשוט להשיב למייל הזה במשפט או שניים. הפידבק מגיע ישירות לצוות שבונה את האפליקציה.

תודה על ההזדמנות 🙂

צוות BetterChoice

---

### מייל 4 (יום 14): חזרה לשגרה
**נושא:** עדיין מתחשק לנסות לעקוב אחרי הארוחות?

היי {$name|},

עברו שבועיים מאז ההרשמה ל-BetterChoice. השגרה עמוסה, וקל להרגל חדש להידחק הצידה.

אם בא לך לחזור לזה, לא חייבים לתעד כל ביס. גם תיעוד של ארוחה אחת ביום עוזר לקבל תמונה ברורה יותר של ההרגלים לאורך זמן.

מתי שמתאים לך לחזור, החשבון מחכה באפליקציה.

צוות BetterChoice
