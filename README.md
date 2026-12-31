# threwbew visits dashboard

Shows who visits threwbew.com: stay time, pages, place and device. Plain HTML, CSS and JavaScript with no build step.

## Files

- `admin.html`, `admin-script.js`, `admin-styles.css`: the dashboard
- `firebase-config.js`: Firebase settings (gitignored; copy `firebase-config.template.js`)

The database rules are in `firestore.rules` in the main site's repository. They allow only the admin's Firebase user UID to read visits.

## Run it

```bash
python3 -m http.server 8011 --bind 127.0.0.1
```

Open <http://localhost:8011/admin.html> and sign in with your Firebase Authentication email and password.

## My devices

- **New visits:** open `threwbew.com/my-device.html` on the device, copy its owner ID and add it under **My devices**.
- **Old visits:** use **Match old visits**, or open an old visit and choose **This was my device**. You see how many visits match before saving. These rules never apply to new visits.

Visit records cannot be deleted here. For a removal request, find the record by IP address and date, then delete it in the Firebase console.
