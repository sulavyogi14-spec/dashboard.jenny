const { Client, GatewayIntentBits, EmbedBuilder, Events, Partials } = require('discord.js');
const mongoose = require('mongoose');
const path = require('path');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMessageTyping,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [
    Partials.Message,
    Partials.Channel,
    Partials.GuildMember,
    Partials.Reaction,
    Partials.User,
  ],
});

const express = require('express');
const axios = require('axios');
const session = require('express-session');
require('dotenv').config();
const { Routes } = require('discord-api-types/v10');
const { REST } = require('@discordjs/rest');
const url = require('url');
const bodyParser = require('body-parser');

const port = 1500;
const app = express();
const rest = new REST({ version: '10' }).setToken(process.env.token);


//* =========================================Express=========================================
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: true,
}));

app.use('/html', express.static(path.join(__dirname, 'dashboard/html')));
app.use('/js', express.static(path.join(__dirname, 'dashboard/js')));
app.use('/css', express.static(path.join(__dirname, 'dashboard/css')));

app.get('/', (req, res) => {
  res.sendFile(__dirname + '/dashboard/html/index.html');
});

app.get('/dashboard.html', (req, res) => {
  res.sendFile(__dirname + '/dashboard/html/dashboard.html');
});

app.get('/server.html', (req, res) => {
  res.sendFile(__dirname + '/dashboard/html/server.html');
});

// Start Server
app.listen(port, () => {
  console.log(`Running on http://localhost:${port}`);
});









//! ============================================= OAuth2 Redirect =============================================

app.get('/api/auth/discord/redirect', async (req, res) => {
        const { code } = req.query;

        if (code) {
                const formData = new URLSearchParams({
                        client_id: process.env.ClientID,
                        client_secret: process.env.ClientSecret,
                        grant_type: 'authorization_code',
                        code: code.toString(),
                        redirect_uri: `http://localhost:${port}/api/auth/discord/redirect`,
                });

                try {
                        const output = await axios.post(
                                'https://discord.com/api/v10/oauth2/token',
                                formData.toString(),
                                {
                                        headers: {
                                                'Content-Type': 'application/x-www-form-urlencoded',
                                        },
                                }
                        );

                                    if (output.data) {
                const access = output.data.access_token;

                const userInfo = await axios.get('https://discord.com/api/v10/users/@me', {
                    headers: {
                        'Authorization': `Bearer ${access}`,
                    },
                });

                const guilds = await axios.get('https://discord.com/api/v10/users/@me/guilds', {
                    headers: {
                        'Authorization': `Bearer ${access}`,
                    },
                });

                const avatarUrl = `https://cdn.discordapp.com/avatars/${userInfo.data.id}/${userInfo.data.avatar}.png`;

                req.session.user = {
                    username: userInfo.data.username,
                    avatar: avatarUrl,
                    guilds: guilds.data

                };
            }

                res.redirect('/dashboard.html');

        } catch (error) {
                console.error('Error during oauth2 token exchange:', error);
                res.status(500).send('Authentication failed.');
        }
} else {
        res.status(400).send('No code provided.');
}
});






//! ============================================== API's ==============================================
app.get('/api/user-info', (req, res) => {
  if (req.session.user) {
    res.json(req.session.user);
  } else {
    res.status(401).send('Unauthorized');
  }
});

app.get('/api/bot-guilds', async (req, res) => {
  try {
    const botGuilds = await rest.get(Routes.userGuilds());

    res.json(botGuilds);
  } catch (error) {
    console.error('Error fetching bot guilds:', error);
    res.status(500).send('Internal Server Error');
  }
});









//! ============================================= Discord Bot =============================================














//! ======================================= MongoDB Connection & Bot Login =======================================
mongoose.connect(process.env.MONGODB_URL)
  .then(() => console.log('MongoDB Connected'))
  .catch(err => console.error('MONGODB connection error:', err));

client.login(process.env.token);