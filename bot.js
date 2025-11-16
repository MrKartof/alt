const { Client, GatewayIntentBits, EmbedBuilder, SlashCommandBuilder, REST, Routes, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { AltDetector } = require('discord-alt-detector');
const fs = require('fs');

let config;
try {
    config = JSON.parse(fs.readFileSync('./bot-config.json', 'utf8'));
} catch (error) {
    console.error('Error loading bot-config.json:', error.message);
    console.log('Please create bot-config.json with your Discord bot settings.');
    process.exit(1);
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildPresences,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

const detector = new AltDetector(config.detectorWeights || {});

let inviteCache = new Map();
let userData = {};

try {
    userData = JSON.parse(fs.readFileSync('./user-data.json', 'utf8'));
} catch (error) {
    userData = {};
}

function saveUserData() {
    fs.writeFileSync('./user-data.json', JSON.stringify(userData, null, 2));
}

async function updateInvites(guild) {
    const invites = await guild.invites.fetch();
    inviteCache.set(guild.id, new Map(invites.map(inv => [inv.code, inv.uses])));
}

client.on('ready', async () => {
    console.log(`✓ Bot logged in as ${client.user.tag}`);
    console.log(`✓ Monitoring ${client.guilds.cache.size} server(s)`);
    console.log(`✓ Alt detection threshold: ${config.alertThreshold || 1} or below`);
    console.log(`✓ Account age threshold: ${config.minAccountAgeDays || 30} days`);

    for (const guild of client.guilds.cache.values()) {
        await updateInvites(guild);
    }

    const commands = [
        new SlashCommandBuilder()
            .setName('check-user')
            .setDescription('Check all users invited by someone')
            .addUserOption(option =>
                option.setName('user')
                    .setDescription('The user to check')
                    .setRequired(true)),
        new SlashCommandBuilder()
            .setName('setup-verify')
            .setDescription('Setup verification panel in a channel')
            .addChannelOption(option =>
                option.setName('channel')
                    .setDescription('The channel to send the panel')
                    .setRequired(true)),
        new SlashCommandBuilder()
            .setName('reset-invites')
            .setDescription('Reset all invite tracking data'),
        new SlashCommandBuilder()
            .setName('export-users')
            .setDescription('Export all invite tracking data to a file'),
        new SlashCommandBuilder()
            .setName('import-users')
            .setDescription('Import invite tracking data from exported file')
            .addAttachmentOption(option =>
                option.setName('file')
                    .setDescription('The exported JSON file')
                    .setRequired(true)),
        new SlashCommandBuilder()
            .setName('check-scammer')
            .setDescription('Check if a user has been marked as a scammer')
            .addUserOption(option =>
                option.setName('user')
                    .setDescription('The user to check')
                    .setRequired(true))
    ];

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN || config.token);
    
    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );
        console.log('✓ Slash commands registered');
    } catch (error) {
        console.error('Error registering commands:', error);
    }
});

client.on('inviteCreate', async (invite) => {
    await updateInvites(invite.guild);
});

client.on('inviteDelete', async (invite) => {
    await updateInvites(invite.guild);
});

client.on('guildMemberAdd', async (member) => {
    try {
        const result = detector.check(member);
        const category = detector.getCategory(result);
        const accountAgeDays = Math.floor((Date.now() - member.user.createdAt.getTime()) / (1000 * 60 * 60 * 24));
        
        const isYoungAccount = accountAgeDays < (config.minAccountAgeDays || 30);
        const isSuspicious = result.total <= (config.alertThreshold || 1);

        let inviterId = null;
        try {
            const newInvites = await member.guild.invites.fetch();
            const oldInvites = inviteCache.get(member.guild.id) || new Map();
            
            for (const [code, invite] of newInvites) {
                const oldUses = oldInvites.get(code) || 0;
                if (invite.uses > oldUses) {
                    inviterId = invite.inviter?.id;
                    console.log(`✓ Detected invite: ${member.user.tag} invited by ${invite.inviter?.tag || 'Unknown'} (Code: ${code})`);
                    break;
                }
            }

            await updateInvites(member.guild);
        } catch (error) {
            console.error('Error tracking invite:', error.message);
        }

        if (!userData[member.guild.id]) userData[member.guild.id] = {};
        
        const userKey = member.id;
        const existingUser = userData[member.guild.id][userKey];
        const isRejoin = !!existingUser;
        const hasVerifiedRole = config.verifiedRoleId ? member.roles.cache.has(config.verifiedRoleId) : false;

        userData[member.guild.id][userKey] = {
            username: member.user.username,
            userId: member.id,
            invitedBy: inviterId,
            isVerified: hasVerifiedRole,
            isAlt: isYoungAccount || isSuspicious,
            isRejoin: isRejoin,
            trustScore: result.total,
            trustLevel: category,
            accountAge: accountAgeDays,
            joinedAt: Date.now()
        };
        
        saveUserData();
        
        if (isYoungAccount || isSuspicious) {
            const reasons = [];
            if (isYoungAccount) {
                reasons.push(`Account only ${accountAgeDays}d old`);
            }
            if (isSuspicious) {
                reasons.push(`Low trust score (${result.total})`);
            }

            const embed = new EmbedBuilder()
                .setTitle('`⚠️` Potential Alt Account')
                .setColor(config.embedColor || '#ff0000')
                .setDescription(`${member.user} just joined\n\n**Reason:** ${reasons.join(' • ')}`)
                .setThumbnail(member.displayAvatarURL())
                .addFields(
                    { name: '`👤` User', value: member.user.username, inline: true },
                    { name: '`📅` Created', value: `<t:${Math.floor(member.user.createdAt.getTime() / 1000)}:R>`, inline: true },
                    { name: '`⏱️` Age', value: `${accountAgeDays}d`, inline: true },
                    { name: '`🔍` Trust', value: category, inline: true },
                    { name: '`⭐` Score', value: `${result.total}`, inline: true }
                )
                .setTimestamp()
                .setFooter({ text: `ID: ${member.id}` });

            if (inviterId) {
                embed.addFields({ name: '`🔗` Invited by', value: `<@${inviterId}>`, inline: true });
            }

            const channel = await client.channels.fetch(config.logChannelId).catch(() => null);
            if (channel && channel.isTextBased()) {
                await channel.send({ embeds: [embed] });
                console.log(`⚠️  Alert sent for ${member.user.tag} (Age: ${accountAgeDays}d, Score: ${result.total})`);
            } else {
                console.error('Log channel not found or not accessible. Check your logChannelId in bot-config.json');
            }
        } else {
            console.log(`✓ ${member.user.tag} passed checks (Age: ${accountAgeDays}d, Score: ${result.total}, Category: ${category})`);
        }
    } catch (error) {
        console.error('Error processing member join:', error);
    }
});

client.on('interactionCreate', async (interaction) => {
    if (interaction.isButton()) {
        if (interaction.customId === 'verify_button') {
            const member = interaction.member;
            const result = detector.check(member);
            const category = detector.getCategory(result);
            const accountAgeDays = Math.floor((Date.now() - member.user.createdAt.getTime()) / (1000 * 60 * 60 * 24));
            
            const isYoungAccount = accountAgeDays < (config.minAccountAgeDays || 30);
            const isSuspicious = result.total <= (config.alertThreshold || 1);

            if (isYoungAccount || isSuspicious) {
                const reasons = [];
                if (isYoungAccount) {
                    reasons.push(`Account only ${accountAgeDays}d old`);
                }
                if (isSuspicious) {
                    reasons.push(`Low trust score (${result.total})`);
                }

                const embed = new EmbedBuilder()
                    .setTitle('`⚠️` Suspicious Verification Attempt')
                    .setColor(config.embedColor || '#ff0000')
                    .setDescription(`${member.user} attempted to verify\n\n**Reason:** ${reasons.join(' • ')}`)
                    .setThumbnail(member.displayAvatarURL())
                    .addFields(
                        { name: '`👤` User', value: member.user.username, inline: true },
                        { name: '`📅` Created', value: `<t:${Math.floor(member.user.createdAt.getTime() / 1000)}:R>`, inline: true },
                        { name: '`⏱️` Age', value: `${accountAgeDays}d`, inline: true },
                        { name: '`🔍` Trust', value: category, inline: true },
                        { name: '`⭐` Score', value: `${result.total}`, inline: true }
                    )
                    .setTimestamp()
                    .setFooter({ text: `ID: ${member.id}` });

                const channel = await interaction.client.channels.fetch(config.logChannelId).catch(() => null);
                if (channel && channel.isTextBased()) {
                    await channel.send({ embeds: [embed] });
                }

                await interaction.reply({
                    content: '`❌` Verification failed. Your account appears suspicious. Please contact a moderator.',
                    ephemeral: true
                });
            } else {
                if (config.verifiedRoleId) {
                    await member.roles.add(config.verifiedRoleId).catch(() => null);
                }

                const embed = new EmbedBuilder()
                    .setTitle('`✅` Successful Verification')
                    .setColor('#00ff00')
                    .setDescription(`${member.user} verified successfully`)
                    .setThumbnail(member.displayAvatarURL())
                    .addFields(
                        { name: '`👤` User', value: member.user.username, inline: true },
                        { name: '`📅` Created', value: `<t:${Math.floor(member.user.createdAt.getTime() / 1000)}:R>`, inline: true },
                        { name: '`⏱️` Age', value: `${accountAgeDays}d`, inline: true },
                        { name: '`🔍` Trust', value: category, inline: true },
                        { name: '`⭐` Score', value: `${result.total}`, inline: true }
                    )
                    .setTimestamp()
                    .setFooter({ text: `ID: ${member.id}` });

                const channel = await interaction.client.channels.fetch(config.logChannelId).catch(() => null);
                if (channel && channel.isTextBased()) {
                    await channel.send({ embeds: [embed] });
                }

                await interaction.reply({
                    content: '`✅` Successfully verified! Welcome to the server.',
                    ephemeral: true
                });

                console.log(`✓ ${member.user.tag} verified successfully (Age: ${accountAgeDays}d, Score: ${result.total})`);
            }
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'setup-verify') {
        const channel = interaction.options.getChannel('channel');

        const embed = new EmbedBuilder()
            .setTitle('`✅` Server Verification')
            .setColor('#5865F2')
            .setDescription('Click the button below to verify yourself and gain access to the server.\n\nThis helps us keep the community safe from bots and alt accounts.')
            .addFields(
                { name: '`📋` What we check', value: 'Account age • Trust score • Activity', inline: false }
            )
            .setTimestamp();

        const button = new ButtonBuilder()
            .setCustomId('verify_button')
            .setLabel('Verify')
            .setStyle(ButtonStyle.Success)
            .setEmoji('✅');

        const row = new ActionRowBuilder().addComponents(button);

        await channel.send({ embeds: [embed], components: [row] });

        await interaction.reply({
            content: `Verification panel sent to ${channel}`,
            ephemeral: true
        });
    }

    if (interaction.commandName === 'reset-invites') {
        if (!interaction.member.permissions.has('Administrator')) {
            await interaction.reply({
                content: '`❌` You need Administrator permissions to use this command.',
                ephemeral: true
            });
            return;
        }

        userData = {};
        saveUserData();

        await interaction.reply({
            content: '`✅` All invite tracking data has been reset.',
            ephemeral: true
        });

        console.log(`⚠️ Invite data reset by ${interaction.user.tag}`);
    }

    if (interaction.commandName === 'export-users') {
        if (!interaction.member.permissions.has('Administrator')) {
            await interaction.reply({
                content: '`❌` You need Administrator permissions to use this command.',
                ephemeral: true
            });
            return;
        }

        const guildData = userData[interaction.guild.id] || {};
        const totalUsers = Object.keys(guildData).length;

        if (totalUsers === 0) {
            await interaction.reply({
                content: '`❌` No user data to export.',
                ephemeral: true
            });
            return;
        }

        const exportData = {
            exportedAt: new Date().toISOString(),
            guildId: interaction.guild.id,
            guildName: interaction.guild.name,
            totalUsers: totalUsers,
            users: guildData
        };

        const fileName = `invite-data-${interaction.guild.id}-${Date.now()}.json`;
        fs.writeFileSync(fileName, JSON.stringify(exportData, null, 2));

        await interaction.reply({
            content: `\`✅\` Exported ${totalUsers} user(s) successfully!`,
            files: [{ attachment: fileName, name: fileName }],
            ephemeral: true
        });

        console.log(`✓ Data exported by ${interaction.user.tag}: ${totalUsers} users`);

        setTimeout(() => {
            try {
                fs.unlinkSync(fileName);
            } catch (e) {}
        }, 5000);
    }

    if (interaction.commandName === 'import-users') {
        if (!interaction.member.permissions.has('Administrator')) {
            await interaction.reply({
                content: '`❌` You need Administrator permissions to use this command.',
                ephemeral: true
            });
            return;
        }

        const attachment = interaction.options.getAttachment('file');
        
        if (!attachment.name.endsWith('.json')) {
            await interaction.reply({
                content: '`❌` Please upload a JSON file.',
                ephemeral: true
            });
            return;
        }

        try {
            const response = await fetch(attachment.url);
            const importData = await response.json();

            if (!importData.users) {
                await interaction.reply({
                    content: '`❌` Invalid file format. Missing user data.',
                    ephemeral: true
                });
                return;
            }

            if (!userData[interaction.guild.id]) userData[interaction.guild.id] = {};
            
            let importedCount = 0;
            for (const [userId, userInfo] of Object.entries(importData.users)) {
                userData[interaction.guild.id][userId] = userInfo;
                importedCount++;
            }

            saveUserData();

            await interaction.reply({
                content: `\`✅\` Successfully imported ${importedCount} user(s)!\n\nFrom: **${importData.guildName || 'Unknown'}**\nExported: ${importData.exportedAt ? `<t:${Math.floor(new Date(importData.exportedAt).getTime() / 1000)}:R>` : 'Unknown'}`,
                ephemeral: true
            });

            console.log(`✓ Data imported by ${interaction.user.tag}: ${importedCount} users`);
        } catch (error) {
            console.error('Import error:', error);
            await interaction.reply({
                content: '`❌` Failed to import data. Make sure the file is a valid export.',
                ephemeral: true
            });
        }
    }

    if (interaction.commandName === 'check-scammer') {
        const targetUser = interaction.options.getUser('user');
        
        await interaction.deferReply({ ephemeral: true });

        try {
            const scammersChannel = await interaction.client.channels.fetch(config.scammersChannelId).catch(() => null);
            
            if (!scammersChannel || !scammersChannel.isTextBased()) {
                await interaction.editReply({
                    content: '`❌` Scammers channel not found. Please set `scammersChannelId` in bot-config.json'
                });
                return;
            }

            let scammerMessages = [];
            let lastId;

            for (let i = 0; i < 10; i++) {
                const options = { limit: 100, cache: false };
                if (lastId) options.before = lastId;

                const messages = await scammersChannel.messages.fetch(options);
                if (messages.size === 0) break;

                messages.forEach(msg => {
                    const mentionsTarget = msg.mentions.users.has(targetUser.id);
                    const containsUser = msg.content.includes('User :');
                    const containsReason = msg.content.includes('Reason :');

                    if (mentionsTarget && containsUser && containsReason) {
                        scammerMessages.push(msg);
                    }
                });

                lastId = messages.last().id;
            }
            
            console.log(`Found ${scammerMessages.length} scammer reports for ${targetUser.username}`);

            if (scammerMessages.length === 0) {
                await interaction.editReply({
                    content: `\`✅\` No scammer reports found for ${targetUser.username}`
                });
                return;
            }

            const embed = new EmbedBuilder()
                .setTitle(`\`⚠️\` Scammer Report for ${targetUser.username}`)
                .setColor('#ff0000')
                .setDescription(`Found **${scammerMessages.length}** report(s)`)
                .setThumbnail(targetUser.displayAvatarURL())
                .setTimestamp();

            for (let i = 0; i < Math.min(scammerMessages.length, 5); i++) {
                const msg = scammerMessages[i];
                const content = msg.content.length > 200 ? msg.content.substring(0, 200) + '...' : msg.content;
                const images = msg.attachments.filter(att => att.contentType?.startsWith('image'));
                
                embed.addFields({
                    name: `\`📝\` Report ${i + 1} by ${msg.author.username}`,
                    value: `${content}\n\n[Jump to Message](${msg.url})${images.size > 0 ? ` • ${images.size} image(s)` : ''}`,
                    inline: false
                });
            }

            if (scammerMessages.length > 5) {
                embed.setFooter({ text: `Showing 5 of ${scammerMessages.length} reports` });
            }

            await interaction.editReply({ embeds: [embed] });

            for (let i = 0; i < Math.min(scammerMessages.length, 3); i++) {
                const msg = scammerMessages[i];
                const images = msg.attachments.filter(att => att.contentType?.startsWith('image'));
                
                if (images.size > 0) {
                    const imageEmbeds = Array.from(images.values()).slice(0, 3).map(img => 
                        new EmbedBuilder()
                            .setTitle(`\`🖼️\` Proof from ${msg.author.username}`)
                            .setImage(img.url)
                            .setColor('#ff0000')
                            .setTimestamp(msg.createdAt)
                    );
                    
                    await interaction.followUp({ embeds: imageEmbeds, ephemeral: true });
                }
            }

        } catch (error) {
            console.error('Error checking scammer:', error);
            await interaction.editReply({
                content: '`❌` Failed to search for scammer reports.'
            });
        }
    }

    if (interaction.commandName === 'check-user') {
        const targetUser = interaction.options.getUser('user');
        const guildData = userData[interaction.guild.id] || {};
        
        console.log(`Checking invites for user ${targetUser.id} (${targetUser.username})`);
        console.log(`Total users in guild data: ${Object.keys(guildData).length}`);
        
        const invitedUsers = Object.values(guildData).filter(u => u.invitedBy === targetUser.id);
        
        console.log(`Found ${invitedUsers.length} users invited by ${targetUser.username}`);

        if (invitedUsers.length === 0) {
            await interaction.reply({
                content: `No users found invited by ${targetUser.username}\n\nMake sure:\n• The bot was online when users joined\n• You're checking the person who invited (not who was invited)\n• Invite tracking is working properly`,
                ephemeral: true
            });
            return;
        }

        const embed = new EmbedBuilder()
            .setTitle(`\`👥\` Users invited by ${targetUser.username}`)
            .setColor('#5865F2')
            .setThumbnail(targetUser.displayAvatarURL())
            .setDescription(`Found **${invitedUsers.length}** user(s)`)
            .setTimestamp();

        const userListPromises = invitedUsers.map(async (u) => {
            const status = [];
            
            const member = await interaction.guild.members.fetch(u.userId).catch(() => null);
            const hasVerifiedRole = member && config.verifiedRoleId ? member.roles.cache.has(config.verifiedRoleId) : false;
            
            if (hasVerifiedRole) {
                status.push('`✅` Verified');
            } else {
                status.push('`❌` Unverified');
            }
            if (u.isRejoin) status.push('`🔄` Rejoined');
            if (u.isAlt) status.push('`⚠️` Alt');
            
            const statusText = status.join(' ');
            return `<@${u.userId}> • ${statusText}`;
        });

        const userList = (await Promise.all(userListPromises)).join('\n');

        if (userList.length > 1024) {
            embed.addFields({ name: '`📋` Invited Users', value: userList.substring(0, 1020) + '...', inline: false });
        } else {
            embed.addFields({ name: '`📋` Invited Users', value: userList, inline: false });
        }

        const stats = {
            verified: invitedUsers.filter(u => u.isVerified).length,
            rejoined: invitedUsers.filter(u => u.isRejoin).length,
            alt: invitedUsers.filter(u => u.isAlt).length
        };

        embed.addFields({
            name: '`📊` Stats',
            value: `Verified: \`${stats.verified}\` • Rejoined: \`${stats.rejoined}\` • Alt: \`${stats.alt}\``,
            inline: false
        });

        await interaction.reply({ embeds: [embed] });
    }
});

client.on('error', (error) => {
    console.error('Discord client error:', error);
});

const token = process.env.DISCORD_BOT_TOKEN || config.token;
if (!token) {
    console.error('❌ No Discord bot token found!');
    console.log('Set DISCORD_BOT_TOKEN environment variable or add "token" to bot-config.json');
    process.exit(1);
}

client.login(token).catch((error) => {
    console.error('Failed to login:', error.message);
    process.exit(1);
});
