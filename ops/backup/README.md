# Nightly database backup

What it does, every night at 02:00 IST:
1. Dumps the `apnaestore` database and checks the file opens.
2. Encrypts it (AES-256) with your backup passphrase.
3. Keeps the newest 7 files in `/home/ubuntu/backups` on the server.
4. Uploads it to Google Drive (account aapnaestore@gmail.com, folder `aapnaestore-backups`).
5. Only after Drive shows the same file size, deletes older Drive copies (keeps newest 7).

6. Copies the uploads folder (product photos, banners, logos) to Drive folder `aapnaestore-backups/uploads`. This copy only adds or updates files and never deletes, so an emptied folder cannot wipe the Drive copy.

Not in the backup: the `.env` files (keep your own safe copy), the dev database, and server setup (nginx, SSL, cron).
Never touches the dev database. No password is ever printed or logged.

## One-time setup (server unless it says Mac)

1. Install rclone:
   `sudo apt update && sudo apt install -y rclone`

2. Choose a backup passphrase (you type it, it is not echoed). Then SAVE THE SAME PASSPHRASE in your password manager. If you lose it, the backups cannot be opened.
   ```
   read -r -s -p "Backup passphrase: " P; echo; printf '%s' "$P" > ~/.backup_passphrase; chmod 600 ~/.backup_passphrase; unset P
   ```

3. Mac: install rclone once (`brew install rclone`, or download from rclone.org/downloads).

4. Connect Google Drive. Server: run `rclone config`, then answer:
   - `n` (new remote), name: `gdrive`
   - storage: type `drive`
   - client_id: press Enter. client_secret: press Enter.
   - scope: choose `drive.file` (the option that says "access to files created by rclone only")
   - service account file: Enter. Edit advanced config: `n`
   - Use web browser to automatically authenticate: `n`
   - It now prints a line starting with `rclone authorize "drive" ...`. Copy that line and run it in a Mac terminal. A browser opens: sign in as aapnaestore@gmail.com and allow. The Mac terminal prints a block of text.
   - Paste that block back into the server prompt (config_token). Do NOT paste it into any chat.
   - Shared Drive: `n`. Keep this remote: `y`. Quit: `q`.

5. Check the connection:
   `rclone mkdir gdrive:aapnaestore-backups && rclone lsd gdrive:`

6. First run by hand:
   `bash /home/ubuntu/apps/ApaneStore-Backend/ops/backup/backup.sh`
   You should see "dump ok" and "OK: backup uploaded". Then `ls -lh ~/backups` and look in Google Drive for the folder.

7. Schedule it. First check the server clock: `timedatectl | grep "Time zone"`. If it says UTC, 02:00 IST is 20:30 UTC:
   `crontab -e`, add this one line at the bottom, save:
   `30 20 * * * bash /home/ubuntu/apps/ApaneStore-Backend/ops/backup/backup.sh >/dev/null 2>&1`

## Every morning (10 seconds)
`cat ~/backups/last_status.txt`  should start with OK and show last night's date.
Full history: `tail -20 ~/backups/backup.log`. A line starting FAILED says why.

## Restore test (do this once now, then every few months)
This uses a brand-new test database. It does not touch the live or dev database.
```
F=$(ls -1t ~/backups/*.dump.gpg | head -1)
gpg --batch --decrypt --passphrase-file ~/.backup_passphrase -o /tmp/restore.dump "$F"
sudo -u postgres createdb apnaestore_restoretest
sudo -u postgres pg_restore -d apnaestore_restoretest --no-owner /tmp/restore.dump
sudo -u postgres psql -d apnaestore_restoretest -c "select count(*) from stores;"
sudo -u postgres dropdb apnaestore_restoretest
rm /tmp/restore.dump
```
The store count should match your live count.

## If the server is lost
1. Make a new server with Postgres and the app installed (code comes from GitHub).
2. Download the newest `.dump.gpg` from Google Drive (sign in as aapnaestore@gmail.com, folder `aapnaestore-backups`).
3. Decrypt with your passphrase and restore into an empty `apnaestore` database as above (with `--no-owner`, then give the app's DB user access).
4. Re-create the `.env` file from your own saved copy (it is NOT in the backup, by design).
5. Images: copy them back from Drive with `rclone copy gdrive:aapnaestore-backups/uploads /home/ubuntu/apps/ApaneStore-Backend/uploads`.
