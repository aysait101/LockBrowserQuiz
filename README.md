# Quiz proctor
Teachers sign in with Google. Students join by link, without an account. Answers stay in Google Forms; this site stores only names, exits and the log.

## Try it on your computer
Install Node.js 22.13 or newer, then in this folder:

    npm install
    npm run demo

Open http://localhost:3000 and sign in with any @school.test address. Open the student link in another browser or a private window. The demo has no Google login and only works on your own computer.

## Google login
1. In Google Cloud Console, with a school account, create a project and set the audience to **Internal**.
2. Create an OAuth client of type **Web application**.
3. Under **Authorized JavaScript origins**, add your live address, e.g. https://quiz.example.com
4. Copy the client ID.

## Go live on Gcore
1. Create an Ubuntu virtual machine with a public IP. Allow ports 80 and 443 in its firewall, and port 22 only from your own address.
2. Point your domain or subdomain to that IP. Google login and HTTPS need a real domain name.
3. Install Docker, copy this folder to the server, then run `cp .env.example .env` and fill in `.env`.
4. Run `docker compose up -d --build`. HTTPS is set up automatically.

Update: copy the new files and run the same command. Don't update during a quiz.
Backup: `docker compose stop app`, then `docker compose cp app:/data ./backup`, then `docker compose start app`.

## Rules
- An exit is: leaving full screen, switching tab or window, or refreshing. Lost internet is logged as offline, not as an exit.
- The student locks on the exit number you choose. The quiz creator can change it at any time and choose the extra attempts when unlocking. Other proctors can unlock for one more attempt.
- Closing the student link stops new students joining. Ending the quiz also covers the form for everyone.
- iPhones and iPads have no usable full screen for web forms, so the site watches for leaving the page. The proctor sees "no full screen on this device".
- Submitting is detected when Google's page changes. For forms with several sections, tick that box, and students press "I have submitted my form".
- A browser cannot stop a student leaving, using a phone, or finding the form address with developer tools. Use managed Chromebooks for strict control.
- Delete old rooms when you no longer need the names and logs.
